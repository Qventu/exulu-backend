import { estimateTokens, tokensForChars } from "@SRC/exulu/context-budget";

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

export type SlimChunk = unknown;
/** A slimmed chunk with the `rerank_score` it had before slimming (undefined when it had none). */
export type ChunkWithRank = { chunk: SlimChunk; score: number | undefined };
export type CapResult = { chunks: SlimChunk[]; omitted: number; savedChars: number };

const MIN_KEPT_CHUNKS = 3;

/**
 * Drops chunks until the JSON of the kept chunks is within capTokens (estimateTokens).
 * Lowest rerank score goes first; chunks without a score go after every scored one;
 * among equals the later chunk goes first. Kept chunks keep their order. At least
 * MIN_KEPT_CHUNKS stay, and a single chunk larger than the cap is kept whole.
 */
export function capChunks(chunks: ChunkWithRank[], capTokens: number): CapResult {
  const dropOrder = chunks
    .map((c, index) => ({ index, score: c.score }))
    .sort((a, b) => {
      const as = a.score === undefined ? Infinity : a.score;
      const bs = b.score === undefined ? Infinity : b.score;
      if (as !== bs) return as - bs;
      return b.index - a.index;
    });
  const dropped = new Set<number>();
  // JSON length of the kept array without re-serializing it: brackets, commas and each chunk's own length.
  const lengths = chunks.map((c) => (JSON.stringify(c.chunk) ?? "null").length);
  let kept = chunks.length;
  let sum = lengths.reduce((n, l) => n + l, 0);
  const keptLength = () => 2 + sum + Math.max(0, kept - 1);
  const totalLength = keptLength();
  for (const { index } of dropOrder) {
    if (tokensForChars(keptLength()) <= capTokens) break;
    if (kept <= MIN_KEPT_CHUNKS) break;
    dropped.add(index);
    kept -= 1;
    sum -= lengths[index] ?? 0;
  }
  return {
    chunks: chunks.filter((_, i) => !dropped.has(i)).map((c) => c.chunk),
    omitted: dropped.size,
    savedChars: Math.max(0, totalLength - keptLength()),
  };
}

const rerankScore = (chunk: unknown): number | undefined =>
  isRecord(chunk) && typeof chunk.rerank_score === "number" && Number.isFinite(chunk.rerank_score)
    ? chunk.rerank_score
    : undefined;

/**
 * Reduce the serialized agentic-retrieval result to `{ chunks }` with only the
 * kept fields. Pure and deterministic: it also runs on stored history on every
 * later turn. An unexpected shape is returned unchanged, and so is any result
 * whose slimmed form would hold less chunk content than the input did.
 * With `capTokens`, the weakest hits are then left out (see capChunks) and the
 * result says how many.
 */
export function slimRetrievalOutput(
  result: string,
  opts?: { capTokens?: number },
): { text: string; savedChars: number; cappedChars?: number } {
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
  const savedChars = Math.max(0, result.length - text.length);
  if (opts?.capTokens === undefined) return { text, savedChars };

  const capped = capChunks(
    chunks.map((chunk, i) => ({ chunk, score: rerankScore(source[i]) })),
    opts.capTokens,
  );
  if (capped.omitted === 0) return { text, savedChars };
  const n = capped.omitted;
  const cappedText = JSON.stringify({
    chunks: capped.chunks,
    omitted_hits: n,
    omitted_note: `${n} lower-ranked hits were left out to save tokens. Search again with a narrower query if the answer is not in the hits above.`,
  });
  // The note can cost more than a tiny omitted hit saves: then keep every hit.
  if (cappedText.length >= text.length) return { text, savedChars };
  return { text: cappedText, savedChars, cappedChars: text.length - cappedText.length };
}

/**
 * toModelOutput for the agentic retrieval tool. The stored/streamed output is
 * untouched; the model sees only the slimmed chunks. Accepts both the SDK's
 * `{ toolCallId, input, output }` argument and the bare output. Outputs that are
 * not a serialized retrieval result (plain messages, preliminary or partial
 * values) get the SDK's default encoding.
 */
export const buildRetrievalModelOutput =
  (hooks?: {
    onSaved?: (savedTokens: number) => void;
    onCapped?: (cappedTokens: number) => void;
    capTokens?: number;
  }) =>
  (arg: unknown): ModelOutput => {
    const output =
      isRecord(arg) && "toolCallId" in arg && "output" in arg ? arg.output : arg;
    const result = isRecord(output) ? output.result : undefined;
    if (typeof result === "string") {
      const { text, savedChars, cappedChars = 0 } = slimRetrievalOutput(result, { capTokens: hooks?.capTokens });
      if (savedChars > 0 || text !== result) {
        if (hooks?.onSaved && savedChars > 0) hooks.onSaved(estimateTokens("x".repeat(savedChars)));
        if (hooks?.onCapped && cappedChars > 0) hooks.onCapped(estimateTokens("x".repeat(cappedChars)));
        return { type: "text", value: text };
      }
    }
    if (typeof output === "string") return { type: "text", value: output };
    return { type: "json", value: output ?? null };
  };
