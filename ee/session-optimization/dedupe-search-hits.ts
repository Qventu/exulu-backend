import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { estimateTokens } from "@SRC/exulu/context-budget";
import type { PrepareStepFn } from "@SRC/exulu/context-guard";
import type { TurnLedger } from "@SRC/exulu/optimization-ledger";

export type DedupeResult = { messages: ModelMessage[]; savedChars: number; replaced: number };

/** The fields a reference keeps from the repeat, because they are what the answer cites. */
const CITATION_FIELDS = ["chunk_id", "item_id", "item_name", "chunk_index", "context"] as const;

const REFERENCE_NOTE = "Identical to that earlier hit. If it is no longer visible, search again.";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const hashContent = (content: string): string => createHash("sha256").update(content.trim()).digest("hex");

/**
 * A search result is a JSON object with a non-empty `chunks` array whose entries are all objects
 * carrying either a string `chunk_content` (a hit) or a string `same_as` (a reference this
 * function wrote, so that a result made only of references is still numbered as a search).
 */
function parseSearchResult(text: string): { parsed: Record<string, unknown>; chunks: Record<string, unknown>[] } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.chunks) || parsed.chunks.length === 0) return undefined;
  const chunks = parsed.chunks;
  const ok = chunks.every(
    (c) => isRecord(c) && (typeof c.chunk_content === "string" || typeof c.same_as === "string"),
  );
  return ok ? { parsed, chunks: chunks as Record<string, unknown>[] } : undefined;
}

function referenceFor(hit: Record<string, unknown>, s: number, k: number): Record<string, unknown> {
  const ref: Record<string, unknown> = {
    same_as: `hit ${k} of search ${s} in this conversation`,
    note: REFERENCE_NOTE,
  };
  for (const key of CITATION_FIELDS) {
    if (hit[key] !== undefined) ref[key] = hit[key];
  }
  return ref;
}

function dedupe(messages: ModelMessage[]): DedupeResult {
  // content hash -> where it first appeared, as sent
  const firstSeen = new Map<string, { s: number; k: number }>();
  let searches = 0;
  let savedChars = 0;
  let replaced = 0;
  let anyChange = false;

  const next = messages.map((message) => {
    if (message.role !== "tool" || !Array.isArray(message.content)) return message;
    let messageChanged = false;
    const content = message.content.map((part) => {
      if (part.type !== "tool-result") return part;
      const output = part.output as { type?: string; value?: unknown } | undefined;
      if (!output || output.type !== "text" || typeof output.value !== "string") return part;
      const search = parseSearchResult(output.value);
      if (!search) return part;

      searches += 1;
      const s = searches;
      const newlySeen = new Map<string, { s: number; k: number }>();
      let resultReplaced = 0;
      const chunks = search.chunks.map((chunk, index) => {
        if (typeof chunk.chunk_content !== "string") return chunk; // a reference: never a target
        const k = index + 1;
        const text = chunk.chunk_content.trim();
        if (text.length === 0) return chunk;
        const hash = hashContent(text);
        const earlier = firstSeen.get(hash);
        if (!earlier) {
          if (!newlySeen.has(hash)) newlySeen.set(hash, { s, k });
          return chunk;
        }
        const ref = referenceFor(chunk, earlier.s, earlier.k);
        // A tiny hit would grow by being replaced: leave it.
        if (JSON.stringify(ref).length >= JSON.stringify(chunk).length) return chunk;
        resultReplaced += 1;
        return ref;
      });
      for (const [hash, where] of newlySeen) firstSeen.set(hash, where);
      if (resultReplaced === 0) return part;

      const value = JSON.stringify({ ...search.parsed, chunks });
      savedChars += Math.max(0, (output.value as string).length - value.length);
      replaced += resultReplaced;
      messageChanged = true;
      return { ...part, output: { ...output, value } } as typeof part;
    });
    if (!messageChanged) return message;
    anyChange = true;
    return { ...message, content } as ModelMessage;
  });

  return { messages: anyChange ? next : messages, savedChars, replaced };
}

/**
 * Pure. Walks the tool results in request order; a search hit whose trimmed content was already
 * seen in an EARLIER search result is replaced by a short reference to that first occurrence.
 * A hit repeated inside one result is left to the retrieval pipeline. References are never
 * targets, so running this on its own output changes nothing. Never throws.
 */
export function dedupeSearchHits(messages: ModelMessage[]): DedupeResult {
  try {
    return dedupe(messages);
  } catch (err) {
    console.error("[EXULU] dedupe search hits failed", err);
    return { messages, savedChars: 0, replaced: 0 };
  }
}

/**
 * The prepareStep for the measure: rewrites what the model sees and registers the saving as one
 * resident amount (key "dedupe"), set on every step, 0 included, so it is counted once per step
 * and a stale amount cannot linger.
 */
export function dedupeSearchHitsStep(ledger: TurnLedger): PrepareStepFn {
  return ({ messages }) => {
    if (!Array.isArray(messages)) return undefined;
    const result = dedupeSearchHits(messages as ModelMessage[]);
    try {
      ledger.addResident("dedupe_search_hits", estimateTokens("x".repeat(result.savedChars)), "dedupe");
    } catch (err) {
      console.error("[EXULU] dedupe search hits ledger failed", err);
    }
    return result.replaced > 0 ? { messages: result.messages as never } : undefined;
  };
}
