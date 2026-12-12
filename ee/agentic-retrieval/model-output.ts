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

/**
 * Reduce the serialized agentic-retrieval result to `{ chunks }` with only the
 * kept fields. Pure and deterministic: it also runs on stored history on every
 * later turn. An unexpected shape is returned unchanged.
 */
export function slimRetrievalOutput(result: string): { text: string; savedChars: number } {
  const unchanged = { text: result, savedChars: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return unchanged;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.chunks)) return unchanged;

  const chunks = parsed.chunks.map((chunk: unknown) => {
    if (!isRecord(chunk)) return chunk;
    const slim: Record<string, unknown> = {};
    for (const key of KEPT_CHUNK_FIELDS) {
      if (chunk[key] !== undefined) slim[key] = chunk[key];
    }
    return slim;
  });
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
