import * as fs from 'fs';
import * as path from 'path';
import { generateText, Output } from 'ai';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import pLimit from 'p-limit';
import { randomUUID } from 'crypto';
import { withRetry } from '@SRC/utils/with-retry';
import * as mammoth from 'mammoth';
import TurndownService from 'turndown';
import WordExtractor from 'word-extractor';
import { officeToText } from "@SRC/utils/office-text";
import { checkLicense } from '@EE/entitlements';
import { executePythonScript } from '@SRC/utils/python-executor';
import { LiteParse } from '@llamaindex/liteparse';
import { resolveOcr } from '@SRC/exulu/resolve-ocr';
import type { ResolveOcrInput } from '@SRC/exulu/resolve-ocr';
import { resolveModel } from '@SRC/exulu/resolve-model';
import type { ProgressFn } from '@SRC/exulu/document-cache/progress';
import { ocrConcurrency, type ProviderLimiters } from './limits';
import { convertOfficeToPdf } from '@SRC/templates/tools/document-render-helpers';

export type DocumentProcessorConfig = {
  vlm?: {
    /**
     * LiteLLM model_name for the VLM page-validation pass (declared in
     * config.litellm.yaml, e.g. "vertex-gemini-2.5-flash"). Resolved via
     * resolveModel() so the VLM pass shares the same tag-based cost controls
     * and provider-switching as chat / embeddings / OCR, and the underlying
     * provider can be swapped without code changes.
     */
    model: string;
    concurrency: number;
  },
  /**
   * OCR settings. `concurrency` is how many OCR chunk calls ONE document runs
   * at once (default 3, 1..8). Reads in chat additionally share a process-wide
   * ceiling of 8 (see limits.ts); knowledge-base processing does not.
   */
  ocr?: {
    concurrency?: number;
  }
  processor: {
    name: "liteparse" | "mistral" | "officeparser"
    /**
     * LiteLLM model_name for the "mistral" OCR processor (declared in
     * config.litellm.yaml). Defaults to "mistral-ocr". OCR is routed through
     * the LiteLLM proxy so it shares the same tag-based cost controls as chat
     * and embeddings, and the underlying provider (mistral / azure_ai /
     * vertex_ai) can be switched without code changes.
     */
    model?: string
    /**
     * Maximum pages per OCR request for the "mistral" processor.
     * Vertex AI OCR rejects documents over 30 pages; the PDF is split into
     * chunks of this size and each chunk is OCR'd independently.
     * Defaults to 25 (safely under the Vertex AI 30-page limit).
     */
    maxPagesPerChunk?: number
  }
  /**
   * Optional cost-attribution context, forwarded to LiteLLM as spend tags
   * (user / role / project / context) for both the OCR pass (resolveOcr) and
   * the VLM page-validation pass (resolveModel). Not yet populated by callers;
   * the wiring is in place so per-user/per-context budgets work the moment
   * attribution is threaded through.
   */
  attribution?: Omit<ResolveOcrInput, "model">
  debugging?: {
    deleteTempFiles?: boolean;
  }
}

export type ProcessedPage = {
  page: number;
  content: string;
  headings?: any;
  image?: string;
  vlm_corrected_text?: string;
  vlm_validated?: boolean;
  /** Set only under tolerateVisionFailures: the vision pass failed for this page, the text is OCR only. */
  vlm_failed?: boolean;
}
export type ProcessedDocument = ProcessedPage[];

type ProcessorOutput = {
  markdown: string,
  json: ProcessedDocument
}

interface VLMValidationResult {
  needs_correction: boolean;
  corrected_text?: string;
  confidence: 'high' | 'medium' | 'low';
  current_page_table?: {
    headers: string[];
    is_continuation: boolean; // true if this table appears to be missing headers
  }
  reasoning: string;
}

async function processDocx(file: Buffer): Promise<ProcessorOutput> {
  const html = await mammoth.convertToHtml({ buffer: file });
  const turndownService = new TurndownService();
  let markdown = turndownService.turndown(html.value);

  // Filter out data:image/ base64 encoded images
  markdown = markdown.replace(/!\[.*?\]\(data:image\/[^)]+\)/g, '');

  // Todo figure out a way to preserver pages
  return {
    json: [{
      page: 1,
      content: markdown,
      headings: [],
    }],
    markdown: markdown,
  };
}

async function processWord(file: Buffer): Promise<ProcessorOutput> {
  const extractor = new WordExtractor();
  const extracted = await extractor.extract(file);
  let content = extracted.getBody();

  // Filter out data:image/ base64 encoded images
  content = content.replace(/!\[.*?\]\(data:image\/[^)]+\)/g, '');

  // Todo figure out a way to preserver pages
  return {
    json: [{
      page: 1,
      content: content,
      headings: [],
    }],
    markdown: content,
  }
}

/**
 * Resolve the dev-supplied VLM `model` string (a LiteLLM model_name from
 * config.litellm.yaml, e.g. "vertex-gemini-2.5-flash") into an `ai` SDK
 * LanguageModel via resolveModel. This routes the VLM page-validation pass
 * through the LiteLLM proxy — same tag-based cost controls and provider
 * switching as chat / embeddings / OCR — and keeps the internal VLM helpers
 * (validateWithVLM / validatePageWithVLM) working with a LanguageModel.
 *
 * Returns undefined when no VLM model is configured. Attribution (user /
 * project / agent / routine) is forwarded for spend tagging when callers
 * populate config.attribution; rbacBypass is set because this is a background
 * package call where model-level access control is delegated to LiteLLM.
 */
async function resolveVlmModel(
  config?: DocumentProcessorConfig,
): Promise<LanguageModel | undefined> {
  const modelId = config?.vlm?.model;
  if (!modelId) return undefined;

  const { languageModel } = await resolveModel({
    modelId,
    user: config?.attribution?.user,
    project: config?.attribution?.project,
    agent: config?.attribution?.agent,
    routine: config?.attribution?.routine,
    rbacBypass: true,
  });

  return languageModel;
}

/**
 * Processes a standalone image file by optionally extracting content using VLM
 */
async function processImage(
  buffer: Buffer,
  paths: ProcessingPaths,
  config?: DocumentProcessorConfig,
  verbose: boolean = false,
  tolerateVisionFailures: boolean = false,
  onProgress?: ProgressFn,
  limiters?: ProviderLimiters,
): Promise<ProcessorOutput> {
  try {
    // Create images directory
    await fs.promises.mkdir(paths.images, { recursive: true });

    // Save the image
    const imagePath = path.join(paths.images, '1.png');
    await fs.promises.writeFile(imagePath, buffer);

    console.log(`[EXULU] Image saved to: ${imagePath}`);

    // Create initial ProcessedDocument with minimal content
    let json: ProcessedDocument = [{
      page: 1,
      content: '', // Empty initially, will be populated by VLM if enabled
      image: imagePath,
      headings: [],
    }];

    // If VLM is enabled, use it to extract content from the image
    const vlmModel = await resolveVlmModel(config);
    if (vlmModel) {
      console.log('[EXULU] Extracting content from image using VLM...');

      json = await validateWithVLM(
        json,
        vlmModel,
        verbose,
        config!.vlm!.concurrency,
        tolerateVisionFailures,
        onProgress,
        limiters,
      );

      // Save the processed result
      await fs.promises.writeFile(
        paths.json,
        JSON.stringify(json, null, 2),
        'utf-8'
      );

      console.log('[EXULU] VLM content extraction complete');

      const correctedCount = json.filter(p => p.vlm_corrected_text).length;
      console.log(`[EXULU] Content extracted: ${correctedCount > 0 ? 'Yes' : 'No'}`);
    } else {
      console.log('[EXULU] No VLM configured, image saved without content extraction');
      console.log('[EXULU] Note: Enable VLM in config to extract text/content from images');

      // Save empty result
      await fs.promises.writeFile(
        paths.json,
        JSON.stringify(json, null, 2),
        'utf-8'
      );
    }

    // Build markdown from content
    const markdown = json.map(p => p.vlm_corrected_text ?? p.content).join('\n\n\n<!-- END_OF_PAGE -->\n\n\n');

    // Save markdown
    await fs.promises.writeFile(paths.markdown, markdown, 'utf-8');

    return {
      markdown: markdown,
      json: json,
    };

  } catch (error) {
    console.error('[EXULU] Error processing image:', error);
    throw error;
  }
}

/**
 * Normalizes markdown content by removing excessive whitespace,
 * especially in table formatting.
 */
function normalizeMarkdownContent(content: string): string {
  const lines = content.split('\n');
  const normalizedLines: string[] = [];

  for (const line of lines) {
    // Check if this is a table row (contains |)
    if (line.includes('|')) {
      // Split by | and strip whitespace from each cell
      const parts = line.split('|');
      const cleanedParts = parts.map(part => part.trim());
      // Rejoin with single space padding
      const normalizedLine = cleanedParts.join(' | ');
      normalizedLines.push(normalizedLine);
    } else {
      // For non-table lines, just strip trailing whitespace
      normalizedLines.push(line.trimEnd());
    }
  }

  return normalizedLines.join('\n');
}

/**
 * Reconstructs markdown headings in corrected text based on the headings hierarchy
 */
function reconstructHeadings(
  correctedText: string,
  headingsHierarchy: any
): string {
  if (!headingsHierarchy || typeof headingsHierarchy !== 'object') {
    return correctedText;
  }

  let result = correctedText;

  // Recursive function to extract all headings with their levels
  function extractHeadingsWithLevels(
    hierarchy: any,
    level: number = 2
  ): Array<{ text: string; level: number }> {
    const headings: Array<{ text: string; level: number }> = [];

    for (const [key, value] of Object.entries(hierarchy)) {
      headings.push({ text: key, level });

      if (value && typeof value === 'object') {
        headings.push(...extractHeadingsWithLevels(value, level + 1));
      }
    }

    return headings;
  }

  const headings = extractHeadingsWithLevels(headingsHierarchy);

  // For each heading, find it in the corrected text and add markdown markers
  for (const { text, level } of headings) {
    const markdownPrefix = '#'.repeat(level);
    const escapedText = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // Look for the heading text at the start of a line without markdown markers
    const regex = new RegExp(
      `^(${escapedText})$`,
      'gm'
    );

    result = result.replace(regex, `${markdownPrefix} $1`);
  }

  return result;
}

/**
 * Validates and potentially corrects all chunks from a page using VLM.
 * `timeoutMs` is set on the chat path only (see ProviderLimiters.visionTimeoutMs).
 */
async function validatePageWithVLM(
  page: ProcessedPage,
  imagePath: string,
  model: LanguageModel,
  timeoutMs?: number,
): Promise<VLMValidationResult> {
  // Read the image as base64
  const imageBuffer = await fs.promises.readFile(imagePath);
  const imageBase64 = imageBuffer.toString('base64');
  const mimeType = 'image/png';

  const prompt = `You are a document validation assistant. Your task is to analyze a page image and correct the output of an OCR/parsing pipeline. The content may include tables, technical diagrams, schematics, and structured text.

---
## CURRENT OCR OUTPUT

${page.content}
---

## YOUR TASK

Compare the page image to the OCR output above. Identify errors, omissions, and formatting issues, then return a structured validation result (see OUTPUT FORMAT below).

---
## VALIDATION CHECKLIST

Work through these checks in order:

### 1. Text Accuracy
- Verify all text is correctly transcribed.
- For minor character-level OCR errors (e.g. "ö" vs "ü", "rn" vs "m"), **prefer the original OCR output** unless you are certain of an error. Do not silently "fix" characters based on guesswork.

### 2. Heading Levels
- Verify that headings use correct Markdown levels (#, ##, ###, ####, #####, ######).
- Determine heading level using the following priority:
  1. **Hierarchical numbering** (strongest signal): e.g. "1" → #, "2.1" → ##, "2.1.1" → ###, "2.1.2.5" → ####
  2. Font size (larger = higher level)
  3. Indentation
  4. Bold/emphasis styling

### 3. Tables

**First, decide whether the table should be Markdown or plain text:**
- Use **Markdown table format** if the table has a consistent, clear header structure and uniform column layout throughout.
- Use **plain text structured description** if the table:
  - Lacks a clear header row
  - Uses mixed or irregular column structures across rows
  - Functions more like a certificate, form, or label layout

**If using Markdown format**, follow these rules strictly:
- Every table must have: header row → separator row → data rows
- Use simple separators only: \`| --- | --- |\` (NOT \`|---|---|\` or long dashes)
- Example:
  \`\`\`
  | Column 1 | Column 2 |
  | --- | --- |
  | Data 1   | Data 2   |
  \`\`\`
- Important: do not use the | character as part of the data inside a cell, this would break the table, if a cell contains a | character, use a capital I.

**Symbol translation rules for table cells:**
- Black/filled dot → \`+\` (active); White/empty dot → \`-\` (inactive)  
  *(e.g. Rufe-LED columns)*
- Green or black checkmark → \`+\` (active); Red or black cross → \`-\` (inactive)

### 4. Multi-Page Table Continuity
- If this page contains a table with a header row that runs to the bottom of the page (suggesting it may continue on the next page), extract the header row and include it in the \`current_page_table.headers\` field.
- If this page contains a table WITHOUT a header row (suggesting it's a continuation from a previous page), set \`current_page_table.is_continuation\` to true and try to identify what the headers might be based on the data structure. Include your best guess for headers in \`current_page_table.headers\`.

### 5. Technical Diagrams & Schematics
If the page contains a flow-chart, schematic, technical drawing or control board layout that is **absent or poorly described** in the OCR output do the following:
- Open a <diagram> tag with the following content:
  <diagram>
    <description>
      Add a detailed description of the diagram here.
    </description>
    <mermaid>
      Add a mermaid diagram schema here that in detail describes the diagram.
    </mermaid>
  </diagram>

### 6. Captions, Icons & Symbols
- Verify that image captions, labels, icons, and checkmarks are present and correctly transcribed.

### 7. Only populate \`corrected_text\` when \`needs_correction\` is true. If the OCR output is accurate, return \`needs_correction: false\` and \`corrected_content: null\`.
`;

  const result = await generateText({
    model: model,
    // Chat path only: a stalled provider must not pin a slot. Without it the SDK default applies, as before.
    ...(timeoutMs ? { abortSignal: AbortSignal.timeout(timeoutMs) } : {}),
    output: Output.object({
      schema: z.object({
        needs_correction: z.boolean(),
        corrected_text: z.string().nullable(),
        current_page_table: z.object({
          headers: z.array(z.string()),
          is_continuation: z.boolean(),
        }).nullable(),
        confidence: z.enum(['high', 'medium', 'low']),
        reasoning: z.string(),
      }),
    }),
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          {
            type: 'image',
            image: `data:${mimeType};base64,${imageBase64}`,
          },
        ],
      },
    ],
  });

  // The structured output is in result.output
  const parsedOutput = result.output as {
    needs_correction: boolean;
    corrected_text: string | null;
    confidence: 'high' | 'medium' | 'low';
    current_page_table?: {
      headers: string[];
      is_continuation: boolean;
    } | null;
    reasoning: string;
  };

  const validation: VLMValidationResult = {
    needs_correction: parsedOutput.needs_correction,
    corrected_text: parsedOutput.corrected_text || undefined,
    confidence: parsedOutput.confidence,
    current_page_table: parsedOutput.current_page_table || undefined,
    reasoning: parsedOutput.reasoning,
  };

  console.log(`[EXULU] VLM validation result: ${JSON.stringify(validation)}`);

  return validation;
}

/**
 * Reconstructs table headers across pages sequentially after parallel VLM processing
 */
export function reconstructTableHeaders(
  document: ProcessedDocument,
  validationResults: Map<number, VLMValidationResult>,
  verbose: boolean = false
): void {
  let lastTableHeaders: string[] | undefined = undefined;

  for (const page of document) {
    const validation = validationResults.get(page.page);
    if (page.vlm_failed) {
      // Nothing is known about this page's table, so headers carried from before it must not reach later pages.
      lastTableHeaders = undefined;
      continue;
    }
    if (!validation) continue;

    const tableInfo = validation.current_page_table;

    // If this page has a table
    if (tableInfo && tableInfo.headers.length > 0) {
      // If it's a continuation and we have previous headers, reconstruct
      if (tableInfo.is_continuation && lastTableHeaders) {
        if (verbose) {
          console.log(`[EXULU] Page ${page.page}: Reconstructing table headers from previous page`);
          console.log(`[EXULU] Previous headers: ${lastTableHeaders.join(' | ')}`);
        }

        // Get the content to modify (corrected or original)
        const contentToModify = page.vlm_corrected_text || page.content;

        // Find the first table in the content and add headers
        const lines = contentToModify.split('\n');
        const firstTableLineIndex = lines.findIndex(line => line.trim().startsWith('|'));

        if (firstTableLineIndex !== -1) {
          // Create header row and separator
          const headerRow = `| ${lastTableHeaders.join(' | ')} |`;
          const separatorRow = `| ${lastTableHeaders.map(() => '---').join(' | ')} |`;

          // Insert headers before the first table row
          lines.splice(firstTableLineIndex, 0, headerRow, separatorRow);

          // Update the content
          const reconstructedContent = lines.join('\n');
          if (page.vlm_corrected_text) {
            page.vlm_corrected_text = reconstructedContent;
          } else {
            page.content = reconstructedContent;
          }

          if (verbose) {
            console.log(`[EXULU] Page ${page.page}: Added table headers successfully`);
          }
        }

        // Update lastTableHeaders if this table also has headers (it might continue further)
        if (!tableInfo.is_continuation) {
          lastTableHeaders = tableInfo.headers;
        }
      } else {
        // This is a new table with headers, store them for next page
        lastTableHeaders = tableInfo.headers;
        if (verbose) {
          console.log(`[EXULU] Page ${page.page}: Storing table headers for potential continuation`);
          console.log(`[EXULU] Headers: ${lastTableHeaders.join(' | ')}`);
        }
      }
    } else {
      // No table on this page, reset the tracking
      lastTableHeaders = undefined;
    }
  }
}

/** Progress is advisory: a throwing callback must never touch processing. */
function safeProgress(onProgress: ProgressFn | undefined, p: Parameters<ProgressFn>[0]): void {
  try {
    onProgress?.(p);
  } catch (error) {
    console.warn('[EXULU] onProgress callback threw; ignored:', error instanceof Error ? error.message : String(error));
  }
}

/** Whether a page gets a vision pass: it has an image and either no text yet or an image/table in its text. */
function needsVisionPass(page: ProcessedPage): boolean {
  if (!page.image) return false;
  if (!page.content) return true;
  const hasImage = page.content.match(/\.(jpeg|jpg|png|gif|webp)/i);
  const hasTable = (page.content.match(/\|/g)?.length || 0) > 1;
  return Boolean(hasImage || hasTable);
}

/**
 * Identifies pages that need VLM validation and validates them in parallel
 */
async function validateWithVLM(
  document: ProcessedDocument,
  model: LanguageModel,
  verbose: boolean = false,
  concurrency: number = 10,
  tolerateVisionFailures: boolean = false,
  onProgress?: ProgressFn,
  limiters?: ProviderLimiters,
): Promise<ProcessedDocument> {
  console.log(`[EXULU] Starting VLM validation for processor output, ${document.length} pages...`);
  console.log(`[EXULU] Concurrency limit: ${concurrency}`);

  // Create a concurrency limiter
  const limit = pLimit(concurrency);

  // Store validation results for post-processing
  const validationResults = new Map<number, VLMValidationResult>();

  // Progress counts the pages that actually get a vision pass.
  const visionTotal = document.filter(needsVisionPass).length;
  let visionDone = 0;
  const reportVisionPage = () => {
    visionDone++;
    safeProgress(onProgress, { phase: "vision", pagesDone: visionDone, pagesTotal: visionTotal });
  };

  // Track metrics
  let validatedCount = 0;
  let correctedCount = 0;

  // Create parallel validation tasks for all pages
  const validationTasks = document.map(page =>
    limit(async () => {
      // Yield control to the event loop to prevent stalling
      // This is critical for BullMQ to renew job locks during long-running operations
      await new Promise(resolve => setImmediate(resolve));

      const imagePath = page.image;

      if (!imagePath) {
        console.warn(`[EXULU] Page ${page.page}: No image found, skipping validation`);
        return;
      }

      // For standalone images, page.content will be empty initially
      // For PDFs/documents, we check if VLM validation is needed based on content
      if (page.content) {
        // Check if page.content has a .jpeg, .jpg, .png, .gif, .webp image
        const hasImage = page.content.match(/\.(jpeg|jpg|png|gif|webp)/i);
        // Check if the content has multiple occurences of |
        const hasTable = (page.content.match(/\|/g)?.length || 0) > 1;

        if (!hasImage && !hasTable) {
          if (verbose) {
            console.log(`[EXULU] Page ${page.page}: No image or table found, SKIPPING VLM validation`);
          }
          return;
        }
      } else {
        // Empty content means this is likely a standalone image that needs content extraction
        if (verbose) {
          console.log(`[EXULU] Page ${page.page}: Standalone image, proceeding with VLM content extraction`);
        }
      }

      // Validate the page
      let validation: VLMValidationResult;
      try {
        console.log(`[EXULU] Validating page ${page.page} with VLM`);
        validation = await withRetry(async () => {
          // Process-wide ceiling (chat paths only), taken per attempt so a retry queues again.
          const attempt = () => validatePageWithVLM(page, imagePath, model, limiters?.visionTimeoutMs);
          return await (limiters ? limiters.vision(attempt) : attempt());
        }, 3);

        // Store validation result for post-processing
        validationResults.set(page.page, validation);
        reportVisionPage();

        if (verbose && validation.current_page_table) {
          console.log(`[EXULU] Page ${page.page} table info:`, {
            headers: validation.current_page_table.headers,
            is_continuation: validation.current_page_table.is_continuation
          });
        }
      } catch (error) {
        console.error(`[EXULU] Error validating page ${page.page} with VLM more than 3 times, skipping:`, error);
        if (tolerateVisionFailures) {
          // The page keeps its OCR text; the caller reports it as unverified.
          page.vlm_failed = true;
          reportVisionPage();
          return;
        }
        // Throw so the job fails
        throw error;
      }

      // Apply corrections to the page
      if (validation.needs_correction && validation.corrected_text) {
        page.vlm_validated = true;

        // Normalize markdown content to remove excessive whitespace
        const normalizedText = normalizeMarkdownContent(validation.corrected_text);

        // Reconstruct headings in the corrected text using the headings hierarchy
        const correctedWithHeadings = reconstructHeadings(
          normalizedText,
          page.headings
        );

        page.vlm_corrected_text = correctedWithHeadings;
        correctedCount++;

        if (verbose) {
          console.log(
            `[EXULU] Page ${page.page}: Corrected (${validation.confidence} confidence)`
          );
          console.log(`[EXULU] Reason: ${validation.reasoning}`);
        }
      } else {
        if (verbose) {
          console.log(
            `[EXULU] Page ${page.page}: No correction needed (${validation.confidence} confidence)`
          );
        }
      }

      validatedCount++;
    })
  );

  // Wait for all parallel validations to complete
  await Promise.all(validationTasks);

  console.log(`[EXULU] VLM validation complete (parallel processing):`);
  console.log(`[EXULU] Validated: ${validatedCount} pages`);
  console.log(`[EXULU] Corrected: ${correctedCount} pages`);

  // Post-process: Reconstruct table headers sequentially
  console.log(`[EXULU] Starting sequential table header reconstruction...`);
  reconstructTableHeaders(document, validationResults, verbose);
  console.log(`[EXULU] Table header reconstruction complete`);

  return document;
}

type ProcessingPaths = {
  json: string,
  markdown: string,
  images: string,
  source: string,
}

async function processDocument(
  filePath: string,
  fileType: string,
  buffer: Buffer,
  tempDir: string,
  config?: DocumentProcessorConfig,
  verbose: boolean = false,
  tolerateVisionFailures: boolean = false,
  onProgress?: ProgressFn,
  limiters?: ProviderLimiters,
): Promise<{
  content: {
    markdown: string,
    json: ProcessedDocument
  }, files: {
    markdown: string,
    json: string
  }
}> {

  console.log('Starting document processing...');
  console.log(`${fileType}: ${filePath}`);
  /* 
  tempDir/
    uuid/
      processed.json
      images/
  */
  const paths: ProcessingPaths = {
    json: path.join(tempDir, `processed.json`),
    markdown: path.join(tempDir, `markdown.md`),
    images: path.join(tempDir, 'images'),
    source: filePath,
  }

  const stripped = filePath.split('.').pop()?.trim().toLowerCase();
  let result: ProcessorOutput;
  switch (stripped) {
    case 'txt':
    case 'md':
      let content = buffer.toString();

      // Filter out data:image/ base64 encoded images
      content = content.replace(/!\[.*?\]\(data:image\/[^)]+\)/g, '');

      result = {
        markdown: content,
        json: [{
          page: 1,
          content: content,
          headings: [],
        }],
      };
      break;
    case 'pdf':
      result = await processPdf(buffer, paths, config, verbose, tolerateVisionFailures, onProgress, limiters);
      break;
    case 'docx':
      result = await processDocx(buffer);
      break;
    case 'doc':
      result = await processWord(buffer);
      break;
    case 'jpg':
    case 'jpeg':
    case 'png':
    case 'gif':
    case 'webp':
      result = await processImage(buffer, paths, config, verbose, tolerateVisionFailures, onProgress, limiters);
      break;

    // A presentation is rendered to PDF and then read like any PDF, with whatever
    // processor is configured. The caller does not choose a parser by file type:
    // slides keep their pictures, charts and screenshots through OCR and the vision pass.
    case 'pptx':
    case 'ppt':
    case 'pptm':
    case 'odp': {
      const pdf = await convertOfficeToPdf(buffer, `.${stripped}`);
      const pdfPath = path.join(tempDir, 'converted.pdf');
      await fs.promises.writeFile(pdfPath, pdf);
      result = await processPdf(pdf, { ...paths, source: pdfPath }, config, verbose, tolerateVisionFailures, onProgress, limiters);
      break;
    }

    // Todo other file types with docx and officeparser
    default:
      throw new Error(`[EXULU] Unsupported file type: ${fileType}`);
  }
  return {
    content: result,
    files: {
      markdown: paths.markdown,
      json: paths.json,
    }
  };
}

/**
 * Writes one PNG per page into `dir` and returns page number -> file path.
 * Kept apart from the liteparse result, whose type has no place for a path.
 */
async function saveScreenshots(
  screenshots: { pageNum: number; imageBuffer: Buffer | Uint8Array }[],
  dir: string,
): Promise<Map<number, string>> {
  await fs.promises.mkdir(dir, { recursive: true });
  const saved = new Map<number, string>();
  for (const screenshot of screenshots) {
    const file = path.join(dir, `${screenshot.pageNum}.png`);
    await fs.promises.writeFile(file, screenshot.imageBuffer);
    saved.set(screenshot.pageNum, file);
  }
  return saved;
}

async function processPdf(
  buffer: Buffer,
  paths: ProcessingPaths,
  config?: DocumentProcessorConfig,
  verbose: boolean = false,
  tolerateVisionFailures: boolean = false,
  onProgress?: ProgressFn,
  limiters?: ProviderLimiters,
): Promise<ProcessorOutput> {
  try {
    let json: ProcessedDocument = [];
    // Call the PDF processor script
    if (config?.processor.name === "officeparser") {
      const text = await officeToText(buffer);
      json = [{
        page: 1,
        content: text,
        headings: [],
      }];

    } else if (config?.processor.name === "mistral") {

      // OCR is routed through the LiteLLM proxy's Mistral-compatible /v1/ocr
      // endpoint (see resolveOcr) rather than the Mistral SDK directly. This
      // gives us tag-based cost control and lets us switch the OCR provider
      // (mistral / azure_ai / vertex_ai) from config.litellm.yaml.
      const resolved = await resolveOcr({
        model: config.processor.model ?? "mistral-ocr",
        ...config.attribution,
        // Chat path only; knowledge-base processing passes no limiters and gets no explicit timeout.
        ...(limiters?.ocrTimeoutMs ? { timeoutMs: limiters.ocrTimeoutMs } : {}),
      });

      // Split the PDF into ≤ N-page chunks before sending to OCR.
      // Vertex AI (and some other providers) reject documents over 30 pages.
      // We use PyMuPDF via a Python helper because it handles edge cases that
      // trip up JS PDF libraries — in particular "phantom password" PDFs that
      // are technically encrypted with an empty string (the OS opens them
      // transparently, but libraries throw without the empty-string fallback).
      const maxPagesPerChunk = config.processor.maxPagesPerChunk ?? 25;
      const chunksDir = path.join(path.dirname(paths.json), 'ocr_chunks');

      const splitResult = await executePythonScript({
        scriptPath: 'ee/python/documents/processing/split_pdf.py',
        args: [paths.source, chunksDir, '--chunk-size', String(maxPagesPerChunk), '--max-size-mb', '25'],
        timeout: 5 * 60 * 1000,
      });

      // split_pdf.py contracts to put nothing but the JSON payload on stdout.
      // If something slips in anyway, the bare SyntaxError only quotes the first
      // few characters ("Unexpected token 'w'") and names neither the script nor
      // the offending output — so re-throw with the actual streams attached.
      let pdfChunks: Array<{ path: string; start_page: number; end_page: number }>;
      try {
        pdfChunks = JSON.parse(splitResult.stdout);
      } catch (err) {
        throw new Error(
          `[EXULU] split_pdf.py returned invalid JSON on stdout: ${(err as Error).message}\n` +
          `stdout: ${splitResult.stdout.slice(0, 500)}\n` +
          `stderr: ${splitResult.stderr.slice(-1000)}`
        );
      }

      console.log(`[EXULU] PDF split into ${pdfChunks.length} chunk(s) for OCR (max ${maxPagesPerChunk} pages each)`);

      // Process chunks in parallel with a concurrency cap to respect rate limits.
      // Each chunk gets a small random jitter to spread out requests.
      const chunkLimit = pLimit(ocrConcurrency(config));
      const ocrTotal = pdfChunks.reduce((sum, c) => sum + (c.end_page - c.start_page), 0);
      let ocrDone = 0;

      const chunkResults = await Promise.all(
        pdfChunks.map((chunk, i) =>
          chunkLimit(async () => {
            // Yield to the event loop so BullMQ can renew job locks during long runs
            await new Promise(resolve => setImmediate(resolve));
            await new Promise(resolve => setTimeout(resolve, Math.floor(Math.random() * 1000) + 200));

            console.log(`[EXULU] OCR chunk ${i + 1}/${pdfChunks.length}: pages ${chunk.start_page}–${chunk.end_page - 1}`);

            const chunkBuffer = await fs.promises.readFile(chunk.path);
            const chunkBase64 = chunkBuffer.toString('base64');

            const chunkResponse = await withRetry(async () => {
              // With limiters (chat paths) the per-document slot (chunkLimit) is held while
              // this waits for the process-wide slot; the process-wide queue never waits on
              // a per-document one, so the nesting cannot deadlock.
              const attempt = () => resolved.ocr({
                type: "document_url",
                document_url: "data:application/pdf;base64," + chunkBase64,
              }, { includeImageBase64: false });
              return await (limiters ? limiters.ocr(attempt) : attempt());
            }, 10);

            // Chunks finish out of order; the shared counter keeps the reported count monotonic.
            ocrDone += chunk.end_page - chunk.start_page;
            safeProgress(onProgress, { phase: "ocr", pagesDone: ocrDone, pagesTotal: ocrTotal });

            return { pages: chunkResponse.pages, offset: chunk.start_page };
          })
        )
      );

      // Merge all chunk pages in document order, offsetting indices to their
      // original positions in the full document.
      const mergedPages = chunkResults
        .sort((a, b) => a.offset - b.offset)
        .flatMap(({ pages, offset }) =>
          pages.map(p => ({ ...p, index: p.index + offset }))
        );

      const parser = new LiteParse({ quiet: true });
      const screenshots = await parser.screenshot(paths.source, undefined);
      const imagePaths = await saveScreenshots(screenshots, paths.images);

      json = mergedPages.map(page => ({
        page: page.index + 1,
        content: page.markdown,
        image: imagePaths.get(page.index + 1),
        headings: [],
      }));

      fs.writeFileSync(paths.json, JSON.stringify(json, null, 2));

    } else if (config?.processor.name === "liteparse") {

      const parser = new LiteParse({ quiet: true });
      const result = await parser.parse(paths.source);
      const screenshots = await parser.screenshot(paths.source, undefined);
      const imagePaths = await saveScreenshots(screenshots, paths.images);

      json = result.pages.map(page => ({
        page: page.pageNum,
        content: page.text,
        image: imagePaths.get(page.pageNum),
      }));

      fs.writeFileSync(paths.json, JSON.stringify(json, null, 2));
    } else {
      // Without this the if/else chain fell through leaving `json` empty, and
      // the document was stored as zero pages with no error anywhere — a silent
      // data-loss path. "docling" in particular used to be a valid value here.
      // Every member of the union is handled above, so TypeScript narrows
      // `processor.name` to `never` here. At runtime a caller can still pass
      // anything, because these configs are routinely built from plain JS or
      // from database rows. String() widens it back for the message.
      const configured = String(config?.processor?.name ?? '');
      throw new Error(
        configured === ''
          ? '[EXULU] No document processor configured. Set processor.name to one of: mistral, liteparse, officeparser.'
          : `[EXULU] Unknown document processor "${configured}". Supported processors are: mistral, liteparse, officeparser.` +
            (configured === 'docling'
              ? ' The "docling" processor was removed: it depended on PyMuPDF, which is AGPL-licensed. Use "mistral" for PDF OCR.'
              : '')
      );
    }

    console.log(`[EXULU] \n✓ Document processing completed successfully`);
    console.log(`[EXULU] Total pages: ${json.length}`);
    console.log(`[EXULU] Output file: ${paths.json}`);

    // Apply VLM validation if enabled
    const vlmModel = config?.vlm?.model ? await resolveVlmModel(config) : undefined;
    if (vlmModel && json.length > 0) {

      json = await validateWithVLM(
        json,
        vlmModel,
        verbose,
        config!.vlm!.concurrency,
        tolerateVisionFailures,
        onProgress,
        limiters,
      );

      console.log('[EXULU] \n📊 Processing Summary:');
      console.log(`[EXULU] Total pages: ${json.length}`);

      const validatedPages = json.filter(p => p.vlm_validated);
      const correctedPages = json.filter(p => p.vlm_corrected_text);

      console.log(`[EXULU] VLM validated pages: ${validatedPages.length}`);
      console.log(`[EXULU] VLM corrected pages: ${correctedPages.length}`);

      // Show examples of corrections
      if (correctedPages.length > 0) {
        console.log('\n🔧 Example Corrections:');
        correctedPages.slice(0, 2).forEach((page) => {
          console.log(`[EXULU] \n  Page ${page.page} (Page ${page.page}):`);
          console.log(`[EXULU]    Original: ${page.content.substring(0, 150)}...`);
          console.log(`[EXULU]    Corrected: ${page.vlm_corrected_text!.substring(0, 150)}...`);
        });
      }

      // Save the validated result back to the JSON file
      await fs.promises.writeFile(
        paths.json,
        JSON.stringify(json, null, 2),
        'utf-8'
      );
    }

    // Memory-efficient: Build markdown incrementally and write to file
    // instead of creating a massive string in memory first
    const markdownStream = fs.createWriteStream(paths.markdown, { encoding: 'utf-8' });

    for (let i = 0; i < json.length; i++) {
      const p = json[i];
      if (!p) continue;
      const content = p.vlm_corrected_text ?? p.content;
      markdownStream.write(content);

      // Add separator between pages (but not after the last page)
      if (i < json.length - 1) {
        markdownStream.write('\n\n\n<!-- END_OF_PAGE -->\n\n\n');
      }
    }

    // Close the stream and wait for it to finish
    await new Promise<void>((resolve, reject) => {
      markdownStream.end(() => resolve());
      markdownStream.on('error', reject);
    });

    console.log(`[EXULU] Validated output saved to: ${paths.json}`);
    console.log(`[EXULU] Validated markdown saved to: ${paths.markdown}`);

    // Read markdown back for return (still needed for compatibility)
    // but at least we've written it efficiently
    const markdown = await fs.promises.readFile(paths.markdown, 'utf-8');

    // Memory optimization: Create minimal return objects
    const processedJson = json.map(e => {
      const finalContent = e.vlm_corrected_text ?? e.content;
      return {
        page: e.page,
        content: finalContent,
        ...(e.vlm_failed ? { vlm_failed: true } : {}),
      };
    });

    // Clear references to large objects to help natural GC
    // V8 will collect these on its next GC cycle
    json.length = 0;
    json = [];

    // Log memory usage for monitoring
    const memUsage = process.memoryUsage();
    console.log(`[EXULU] Memory after document processing: ${Math.round(memUsage.heapUsed / 1024 / 1024)}MB / ${Math.round(memUsage.heapTotal / 1024 / 1024)}MB`);

    return {
      markdown: markdown,
      json: processedJson,
    };

  } catch (error) {
    console.error('[EXULU] Error processing document:', error);
    throw error;
  }
}

const loadFile = async (
  file: string | Buffer,
  name: string,
  tempDir: string
): Promise<{ filePath: string, fileType: string, buffer: Buffer }> => {
  // if Buffer provided, store to temp file
  let filePath = file as string;
  let fileType = name?.split('.').pop();
  if (!fileType) {
    throw new Error('[EXULU] File name does not include extension, extension is required for document processing.');
  }
  // Can be any file type
  const UUID = randomUUID();
  let buffer: Buffer;
  if (Buffer.isBuffer(file)) {
    filePath = path.join(tempDir, `${UUID}.${fileType}`);
    await fs.promises.writeFile(filePath, file);
    buffer = file;
  } else {
    // Check if external url or local file path
    filePath = filePath.trim();
    if (filePath.startsWith('http')) {
      // Download the file from the url
      const response = await fetch(filePath);
      const array: ArrayBuffer = await response.arrayBuffer();
      // save file to temp file
      const tempFilePath = path.join(tempDir, `${UUID}.${fileType}`);
      await fs.promises.writeFile(tempFilePath, Buffer.from(array));
      buffer = Buffer.from(array);
      filePath = tempFilePath;
    } else {
      // Read the file from the local path
      buffer = await fs.promises.readFile(file);
    }
  }

  return { filePath, fileType, buffer: buffer };
}

// Example usage
export async function documentProcessor({
  file,
  name,
  config,
  tolerateVisionFailures,
  onProgress,
  limiters,
}: {
  file: string | Buffer;
  name: string;
  config?: DocumentProcessorConfig;
  /** A page whose vision pass failed keeps its OCR text and is flagged `vlm_failed` instead of failing the document. */
  tolerateVisionFailures?: boolean;
  /** Reports OCR progress per finished chunk and vision progress per finished page. */
  onProgress?: ProgressFn;
  /**
   * Process-wide ceilings on OCR and vision calls. Passed by the chat paths only (extractDocument);
   * absent for knowledge-base processing, which keeps its per-document limits unchanged.
   */
  limiters?: ProviderLimiters;
}): Promise<ProcessedDocument | undefined> {

  const license = checkLicense()

  if (!license["advanced-document-processing"]) {
    throw new Error("Advanced document processing is an enterprise feature, please add a valid Exulu enterprise license key to use it.")
  }

  // Temp dir at the root of the project
  const uuid = randomUUID()
  const tempDir = path.join(process.cwd(), 'temp', uuid);
  // Track files to delete locally per job to avoid race conditions in parallel execution
  const localFilesAndFoldersToDelete: string[] = [tempDir];
  console.log(`[EXULU] Temporary directory for processing document ${name}: ${tempDir}`);

  // Create the temporary directory
  await fs.promises.mkdir(tempDir, { recursive: true });

  // Create a .txt file in the temp directory with the current timestamp
  // this can be used to clean up lost temp files that are not deleted by
  // the job after a certain amount of time.
  const timestamp = new Date().toISOString();
  await fs.promises.writeFile(path.join(tempDir, 'created_at.txt'), timestamp);

  try {
    const {
      filePath,
      fileType,
      buffer
    } = await loadFile(file, name, tempDir);

    let supportedTypes: string[] = [];
    switch (config?.processor.name) {
      case "officeparser":
        supportedTypes = ['docx', 'pptx', 'ppt', 'pptm', 'xlsx', 'odt', 'odp', 'ods', 'pdf', 'rtf', 'csv', 'md', 'html'];
        break;
      case "liteparse":
        supportedTypes = ['pdf', 'doc', 'docx', 'docm', 'odt', 'rtf', 'ppt', 'pptx', 'pptm', 'odp', 'xls', 'xlsx', 'xlsm', 'ods', 'csv', 'tsv'];
        break;
      case "mistral":
        supportedTypes = ['pdf', 'docx', 'doc', 'pptx', 'ppt', 'pptm', 'odp', 'txt', 'md', 'jpg', 'jpeg', 'png', 'gif', 'webp'];
        break;
    }

    if (!supportedTypes.includes(fileType.toLowerCase())) {
      throw new Error(`[EXULU] Unsupported file type: ${fileType.toLowerCase()} for Exulu document processor, the ${config?.processor.name} processor only supports the following file types: ${supportedTypes.join(', ')}.`);
    }

    // Process document with VLM validation enabled
    const { content } = await processDocument(
      filePath,
      fileType,
      buffer,
      tempDir,
      config,
      true,
      tolerateVisionFailures,
      onProgress,
      limiters,
    );

    return content.json;

  } catch (error) {
    console.error('Error during chunking:', error);
    throw error;
  } finally {
    if (config?.debugging?.deleteTempFiles !== false) {
      // Delete the temp directory using the local array to avoid race conditions
      for (const file of localFilesAndFoldersToDelete) {
        try {
          await fs.promises.rm(file, { recursive: true });
          console.log(`[EXULU] Deleted file or folder: ${file}`);
        } catch (error) {
          console.error(`[EXULU] Error deleting file or folder: ${file}`, error);
          console.log(`[EXULU] File or folder still exists: ${file}`);
        }
      }
    }
  }
}