import { estimateTokens } from "@SRC/exulu/context-budget";

type ModelOutput = { type: "text"; value: string } | { type: "json"; value: unknown };

/**
 * What the model needs from a search hit: the content and the citation fields.
 * The order here is the key order of the slimmed chunk, so the text is
 * byte-identical for the same input regardless of the input's key order.
 */
const KEPT_CHUNK_FIELDS = [
  "chunk_content",
  "chunk_id",
  "chunk_index",
  "chunk_metadata",
  "chunk_source",
  "item_id",
  "item_name",
  "item_external_id",
  "item_updated_at",
  "item_fields",
  "context",
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const hasContent = (chunk: unknown): chunk is Record<string, unknown> =>
  isRecord(chunk) && typeof chunk.chunk_content === "string" && chunk.chunk_content.length > 0;

const contentChars = (chunk: unknown): number =>
  isRecord(chunk) && typeof chunk.chunk_content === "string" ? chunk.chunk_content.length : 0;

/** Chunks of every step, in step order. */
const stepChunks = (parsed: Record<string, unknown>): unknown[] =>
  Array.isArray(parsed.steps)
    ? parsed.steps.flatMap((step: unknown) =>
        isRecord(step) && Array.isArray(step.chunks) ? step.chunks : [],
      )
    : [];

/**
 * Total content characters the input held across top-level and step chunks,
 * counting each chunk_id once (chunks without one all count).
 */
function inputContentChars(parsed: Record<string, unknown>): number {
  const seen = new Set<string>();
  let total = 0;
  const all = [...(Array.isArray(parsed.chunks) ? parsed.chunks : []), ...stepChunks(parsed)];
  for (const chunk of all) {
    if (isRecord(chunk) && typeof chunk.chunk_id === "string") {
      if (seen.has(chunk.chunk_id)) continue;
      seen.add(chunk.chunk_id);
    }
    total += contentChars(chunk);
  }
  return total;
}

/**
 * Older pipeline versions stored `chunks: []` and kept the retrieved chunks,
 * with their content, in `steps[].chunks`. Collect those: step order, chunks
 * without content dropped, duplicates by chunk_id kept once (first wins).
 */
function legacyChunks(parsed: Record<string, unknown>): unknown[] {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const chunk of stepChunks(parsed)) {
    if (!hasContent(chunk)) continue;
    if (typeof chunk.chunk_id === "string") {
      if (seen.has(chunk.chunk_id)) continue;
      seen.add(chunk.chunk_id);
    }
    out.push(chunk);
  }
  return out;
}

/**
 * Reduce the serialized agentic-retrieval result to `{ chunks }` with only the
 * kept fields. Pure and deterministic: it also runs on stored history on every
 * later turn. An unexpected shape is returned unchanged, and so is any result
 * whose slimmed form would hold less chunk content than the input did.
 */
export function slimRetrievalOutput(result: string): { text: string; savedChars: number } {
  const unchanged = { text: result, savedChars: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return unchanged;
  }
  if (!isRecord(parsed)) return unchanged;

  let source: unknown[];
  if (Array.isArray(parsed.chunks) && parsed.chunks.length > 0) {
    source = parsed.chunks;
  } else if (parsed.chunks === undefined || Array.isArray(parsed.chunks)) {
    source = legacyChunks(parsed);
    if (source.length === 0) return unchanged;
  } else {
    return unchanged;
  }

  const chunks = source.map((chunk: unknown) => {
    if (!isRecord(chunk)) return chunk;
    const slim: Record<string, unknown> = {};
    for (const key of KEPT_CHUNK_FIELDS) {
      if (chunk[key] !== undefined) slim[key] = chunk[key];
    }
    return slim;
  });
  // Safety net: never trade evidence for tokens, whatever the shape.
  if (chunks.reduce<number>((n, c) => n + contentChars(c), 0) < inputContentChars(parsed)) {
    return unchanged;
  }
  const text = JSON.stringify({ chunks });
  return { text, savedChars: Math.max(0, result.length - text.length) };
}

/**
 * toModelOutput for the agentic retrieval tool. The stored/streamed output is
 * untouched; the model sees only the slimmed chunks. Accepts both the SDK's
 * `{ toolCallId, input, output }` argument and the bare output. Outputs that are
 * not a serialized retrieval result (plain messages, preliminary or partial
 * values) get the SDK's default encoding.
 */
export const buildRetrievalModelOutput =
  (onSaved?: (savedTokens: number) => void) =>
  (arg: unknown): ModelOutput => {
    const output =
      isRecord(arg) && "toolCallId" in arg && "output" in arg ? arg.output : arg;
    const result = isRecord(output) ? output.result : undefined;
    if (typeof result === "string") {
      const { text, savedChars } = slimRetrievalOutput(result);
      if (savedChars > 0 || text !== result) {
        if (onSaved && savedChars > 0) onSaved(estimateTokens("x".repeat(savedChars)));
        return { type: "text", value: text };
      }
    }
    if (typeof output === "string") return { type: "text", value: output };
    return { type: "json", value: output ?? null };
  };
