import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { tokensForChars } from "@SRC/exulu/context-budget";
import type { PrepareStepFn } from "@SRC/exulu/context-guard";
import type { TurnLedger } from "@SRC/exulu/optimization-ledger";

export type DedupeResult = { messages: ModelMessage[]; savedChars: number; replaced: number };

/** The fields a reference keeps from the repeat, because they are what the answer cites. */
export const CITATION_FIELDS = ["chunk_id", "item_id", "item_name", "chunk_index", "context"] as const;

const TAG_HEX_CHARS = 8;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * A search result is a JSON object with a non-empty `chunks` array whose entries are all objects
 * carrying either a string `chunk_content` (a hit), a string `same_as` (a reference this
 * function wrote, so that a result made only of references is still recognised and idempotent) or
 * `collapsed: true` (a hit shortened by collapseOldToolOutputs, which has no content to compare).
 */
export function parseSearchResult(text: string): { parsed: Record<string, unknown>; chunks: Record<string, unknown>[] } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.chunks) || parsed.chunks.length === 0) return undefined;
  const chunks = parsed.chunks;
  const ok = chunks.every(
    (c) =>
      isRecord(c) && (typeof c.chunk_content === "string" || typeof c.same_as === "string" || c.collapsed === true),
  );
  return ok ? { parsed, chunks: chunks as Record<string, unknown>[] } : undefined;
}

const referenceNote = (tag: string) =>
  `Identical to the earlier hit with hit_ref ${tag} in this conversation. If that hit is no longer visible, search again.`;

function referenceFor(hit: Record<string, unknown>, tag: string): Record<string, unknown> {
  const ref: Record<string, unknown> = { same_as: tag, note: referenceNote(tag) };
  for (const key of CITATION_FIELDS) {
    if (hit[key] !== undefined) ref[key] = hit[key];
  }
  return ref;
}

/** The hit with its tag as the first key (the very same object when it already has it). */
function tagged(hit: Record<string, unknown>, tag: string): Record<string, unknown> {
  if (hit.hit_ref === tag && Object.keys(hit)[0] === "hit_ref") return hit;
  const { hit_ref: _old, ...rest } = hit;
  return { hit_ref: tag, ...rest };
}

export type DedupeOptions = {
  /** Full hex digest of the trimmed content; the tag is its first 8 characters. Tests inject a weak one. */
  hash?: (trimmedContent: string) => string;
};

function dedupe(messages: ModelMessage[], hash: (text: string) => string): DedupeResult {
  // tag -> the trimmed content of the first hit that carried it, as sent
  const owners = new Map<string, string>();
  let oldChars = 0;
  let newChars = 0;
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

      const registered = new Map<string, string>();
      let changed = false;
      const chunks = search.chunks.map((chunk) => {
        if (chunk.collapsed === true) return chunk; // shortened: never tagged, never a target
        if (typeof chunk.chunk_content !== "string") return chunk; // a reference: never a target
        const text = chunk.chunk_content.trim();
        if (text.length === 0) return chunk;
        const tag = "h" + hash(text).slice(0, TAG_HEX_CHARS);
        const own = tagged(chunk, tag);
        const owner = owners.get(tag);
        if (owner === undefined) {
          if (!registered.has(tag)) registered.set(tag, text);
        } else if (owner === text) {
          const ref = referenceFor(chunk, tag);
          // A tiny hit would grow by being replaced: leave it.
          if (JSON.stringify(ref).length < JSON.stringify(own).length) {
            replaced += 1;
            changed = true;
            return ref;
          }
        }
        if (own !== chunk) changed = true;
        return own;
      });
      for (const [tag, text] of registered) owners.set(tag, text);
      if (!changed) return part;

      const value = JSON.stringify({ ...search.parsed, chunks });
      oldChars += output.value.length;
      newChars += value.length;
      messageChanged = true;
      return { ...part, output: { ...output, value } } as typeof part;
    });
    if (!messageChanged) return message;
    anyChange = true;
    return { ...message, content } as ModelMessage;
  });

  return { messages: anyChange ? next : messages, savedChars: Math.max(0, oldChars - newChars), replaced };
}

/**
 * Pure. Every hit of every recognised search result gets a short tag (`hit_ref`, first key) derived
 * from its trimmed content, so a tag never depends on what else is in the request. A hit whose
 * content was already seen in an EARLIER search result is replaced by a reference naming that tag.
 * A hit repeated inside one result is left to the retrieval pipeline; a different content that
 * collides on the tag is never replaced; references are never targets, so running this on its own
 * output changes nothing. savedChars is net of the tags added. Never throws.
 */
export function dedupeSearchHits(messages: ModelMessage[], options: DedupeOptions = {}): DedupeResult {
  try {
    return dedupe(messages, options.hash ?? sha256Hex);
  } catch (err) {
    console.error("[EXULU] dedupe search hits failed", err);
    return { messages, savedChars: 0, replaced: 0 };
  }
}

/**
 * The prepareStep for the measure: rewrites what the model sees and registers the saving as one
 * resident amount (key "dedupe"), net of the tags, set on every step, 0 included, so it is counted once per step
 * and a stale amount cannot linger.
 */
export function dedupeSearchHitsStep(ledger: TurnLedger): PrepareStepFn {
  return ({ messages }) => {
    if (!Array.isArray(messages)) return undefined;
    const result = dedupeSearchHits(messages as ModelMessage[]);
    try {
      ledger.addResident("dedupe_search_hits", tokensForChars(result.savedChars), "dedupe");
    } catch (err) {
      console.error("[EXULU] dedupe search hits ledger failed", err);
    }
    return result.messages !== messages ? { messages: result.messages as never } : undefined;
  };
}
