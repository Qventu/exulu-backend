import type { ModelMessage } from "ai";
import { CITATION_FIELDS, parseSearchResult } from "./dedupe-search-hits";

export type CollapseResult = { messages: ModelMessage[]; savedChars: number; collapsed: number };

/** Turns are shortened in batches of this many, so the sent prefix changes rarely (prompt caching). */
export const COLLAPSE_BATCH_TURNS = 3;
/** Outputs up to this long are never touched. */
export const COLLAPSE_MIN_CHARS = 1200;
/** How much of a plain output survives. */
export const COLLAPSE_PREVIEW_CHARS = 400;
/** How much of a search hit's content survives. */
export const HIT_PREVIEW_CHARS = 200;
export const COLLAPSE_NOTE =
  "Shortened by session optimization because this output is from an earlier turn. Call the tool again if you need the full output.";

export type CollapseOptions = { keepTurns: number };

function outputText(output: { type?: string; value?: unknown }): string {
  return (output.type === "text" || output.type === "error-text") && typeof output.value === "string" ? output.value : JSON.stringify(output.value ?? output);
}

function shortenSearch(search: NonNullable<ReturnType<typeof parseSearchResult>>): string {
  const chunks = search.chunks.map((hit) => {
    // A reference or an already shortened hit has no content to cut: keep it as it is.
    if (typeof hit.chunk_content !== "string") return hit;
    const short: Record<string, unknown> = { collapsed: true };
    for (const key of CITATION_FIELDS) {
      if (hit[key] !== undefined) short[key] = hit[key];
    }
    short.preview = hit.chunk_content.slice(0, HIT_PREVIEW_CHARS);
    return short;
  });
  return JSON.stringify({ ...search.parsed, chunks, collapsed_note: COLLAPSE_NOTE });
}

/** Our own output: a shortened search result carries the note as a key, a plain one ends with it. */
function isShortened(text: string): boolean {
  return text.endsWith(" …[" + COLLAPSE_NOTE + "]") || text.includes('"collapsed_note":' + JSON.stringify(COLLAPSE_NOTE));
}

function shortenText(text: string): string {
  const search = parseSearchResult(text);
  if (search) return shortenSearch(search);
  return text.slice(0, COLLAPSE_PREVIEW_CHARS) + " …[" + COLLAPSE_NOTE + "]";
}

function collapse(messages: ModelMessage[], keepTurns: number): CollapseResult {
  const turns = messages.filter((m) => m.role === "user").length;
  const boundary = Math.floor((turns - keepTurns) / COLLAPSE_BATCH_TURNS) * COLLAPSE_BATCH_TURNS;
  if (boundary <= 0) return { messages, savedChars: 0, collapsed: 0 };

  let turn = 0;
  let savedChars = 0;
  let collapsed = 0;
  let anyChange = false;

  const next = messages.map((message) => {
    if (message.role === "user") turn += 1;
    if (turn < 1 || turn > boundary) return message;
    if (message.role !== "tool" || !Array.isArray(message.content)) return message;
    let messageChanged = false;
    const content = message.content.map((part) => {
      if (part.type !== "tool-result") return part;
      const output = part.output as { type?: string; value?: unknown } | undefined;
      // Media and other multi-part outputs have no text to cut.
      if (!output || output.type === "content") return part;
      const text = outputText(output);
      if (text.length <= COLLAPSE_MIN_CHARS || isShortened(text)) return part;
      const short = shortenText(text);
      if (short.length >= text.length) return part;
      savedChars += text.length - short.length;
      collapsed += 1;
      messageChanged = true;
      // A failed call keeps its failure signal; everything else becomes plain text.
      const isError = output.type === "error-text" || output.type === "error-json";
      return { ...part, output: { type: isError ? "error-text" : "text", value: short } } as typeof part;
    });
    if (!messageChanged) return message;
    anyChange = true;
    return { ...message, content } as ModelMessage;
  });

  return { messages: anyChange ? next : messages, savedChars, collapsed };
}

/**
 * Pure. Shortens the tool outputs of older turns (a turn starts at every user message) in batches
 * of COLLAPSE_BATCH_TURNS, keeping at least `keepTurns` recent turns untouched. A search result
 * keeps its citation fields and a short preview per hit; any other output keeps its first
 * COLLAPSE_PREVIEW_CHARS. Running it on its own output changes nothing. Never mutates the input,
 * never throws.
 */
export function collapseOldToolOutputs(messages: ModelMessage[], options: CollapseOptions): CollapseResult {
  try {
    return collapse(messages, options.keepTurns);
  } catch (err) {
    console.error("[EXULU] collapse old tool outputs failed", err);
    return { messages, savedChars: 0, collapsed: 0 };
  }
}
