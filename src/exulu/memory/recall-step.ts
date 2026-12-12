import type { PrepareStepFn } from "@SRC/exulu/context-guard";
import { memoryPromptLine, type RecalledMemory } from "./recall-collector";
import { MAX_QUERY_CHARS } from "./recall-query";
import type { RecallResult } from "./recall";

/** Follow-up searches one answer may run; bounds the cost of a long tool loop. */
export const MAX_FOLLOW_UP_RECALLS = 4;
const MAX_VALUE_CHARS = 200;

/**
 * Memory recall during the turn.
 *
 * The first recall runs before the model starts, with the user's message as the
 * search text. What a request is really about often only shows once the agent has
 * looked something up: the user writes a product the way they know it, and the
 * agent's first lookups resolve it to the name the memories use. A memory that
 * names that product is then never recalled, although it is exactly the one that
 * should steer the rest of the answer.
 *
 * So after each step that called tools, the memory is searched again with what
 * the agent just asked its tools. Memories not recalled before are appended to
 * a trailing user message for the remaining steps (the system prompt is never
 * changed, so the provider's prompt cache survives), added to the recall
 * collector (so they show up as recalled and count as used) and to the list the
 * knowledge search receives.
 */
export function memoryRecallStep(recall: Pick<RecallResult, "followUp">): PrepareStepFn {
  if (!recall.followUp) return () => undefined;
  const followUp = recall.followUp;
  const found: RecalledMemory[] = [];
  const asked = new Set<string>();
  let lastStepSeen = 0;

  return async ({ steps, messages }) => {
    const all = steps ?? [];
    // Each finished step is looked at once, however often the hook runs.
    for (let i = lastStepSeen; i < all.length; i++) {
      if (asked.size >= MAX_FOLLOW_UP_RECALLS) break;
      const query = toolCallQuery(all[i]?.toolCalls);
      if (!query || asked.has(query.toLowerCase())) continue;
      asked.add(query.toLowerCase());
      found.push(...(await followUp(query)));
    }
    lastStepSeen = all.length;
    if (found.length === 0) return undefined;
    // The system prompt stays as it is: changing it would change the first bytes of
    // the request and discard the provider's prompt cache. The note is appended as
    // the last message instead. A step's messages apply to that step only, so it is
    // added again on every later step, with the same text for the same memories.
    return { messages: [...(messages ?? []), { role: "user", content: buildFollowUpBlock(found) }] };
  };
}

export function buildFollowUpBlock(memories: RecalledMemory[]): string {
  return [
    "More memories, found for what you looked up while working on this answer. They count like the memories above:",
    "use them where relevant, cite them the same way, and where one of them corrects or narrows another memory for the",
    "exact product or case at hand, follow the more specific one.",
    ...memories.map(memoryPromptLine),
  ].join("\n");
}

/**
 * Search text from the tool calls of one step: the short text arguments the
 * agent wrote (questions, keywords, names, numbers), each word once. Long or
 * multi-line arguments (file contents, scripts), file paths and ids carry no
 * signal for a memory search and are left out.
 */
export function toolCallQuery(toolCalls: Array<{ toolName?: string; input?: unknown }> | undefined): string {
  const words: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const v = value.trim();
    if (v.length < 2 || v.length > MAX_VALUE_CHARS || v.includes("\n")) return;
    if (UUID.test(v) || PATH.test(v)) return;
    for (const w of v.split(/\s+/)) {
      const key = w.toLowerCase();
      if (!w || seen.has(key)) continue;
      seen.add(key);
      words.push(w);
    }
  };
  const walk = (value: unknown, depth: number) => {
    if (typeof value === "string") add(value);
    else if (depth < 3 && Array.isArray(value)) value.forEach((v) => walk(v, depth + 1));
    else if (depth < 3 && value && typeof value === "object") Object.values(value as object).forEach((v) => walk(v, depth + 1));
  };
  for (const call of toolCalls ?? []) walk(call?.input, 0);
  return words.join(" ").slice(0, MAX_QUERY_CHARS).trim();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATH = /^\S*\/\S*$|^\S+\.[a-z0-9]{1,5}$/i;
