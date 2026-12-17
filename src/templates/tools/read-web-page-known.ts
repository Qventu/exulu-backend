import { sanitizeToolName } from "@SRC/utils/sanitize-tool-name";
import { INTERNET_SEARCH_TOOL_NAME } from "./perplexity";

/**
 * Which page addresses the page reader may open without asking.
 *
 * Why: the text of a web page can carry hidden instructions. If the model
 * follows them, it could be steered into opening an address that carries
 * information from the conversation (`https://evil.example/?d=<secret>`), and
 * the server would send it. So an address is opened unasked only when the whole
 * address already stands, character for character, in text the person wrote or
 * in the address fields of a web search result of this conversation. An address
 * the model composed itself, or took from a page it read, asks first.
 *
 * The comparison is exact on purpose. Host names are compared without regard to
 * case (they have none), everything else is compared as written: another scheme,
 * path, query, port, user name, letter case or number of slashes could each
 * carry information. Only one slash at the very end of the path is ignored.
 *
 * Not everything in a user message is the person's typing, and not everything
 * in a search result is an address the search found:
 * - the turn context (file names, recalled memories), a conversation summary
 *   and the prompt a parent agent writes for a sub-agent are skipped;
 * - of a search result only `citations` and `search_results[].url` count. The
 *   provider's answer text and the snippets are written from page text or from
 *   the model's own query, so they could be made to repeat any address.
 */

/** Opening of the prompt a parent agent writes for an agent it calls as a tool (agent-as-tool.ts). */
export const SUB_AGENT_PROMPT_PREFIX = "The user has asked the following question: ";

/** User-role text that the person did not type: turn-context.ts, compact-session.ts, agent-as-tool.ts. */
const NOT_TYPED_PREFIXES = ["<turn-context>", "[Conversation summary", SUB_AGENT_PROMPT_PREFIX];
const typedByThePerson = (text: string): boolean => !NOT_TYPED_PREFIXES.some((prefix) => text.startsWith(prefix));

const SEARCH_TOOL_KEY = sanitizeToolName(INTERNET_SEARCH_TOOL_NAME);

// An address longer than this is never known.
const MAX_ADDRESS_CHARS = 2048;
const WITH_SCHEME = /https?:\/\/[^\s<>"'`\\]+/gi;
const WITHOUT_SCHEME = /(?<![\w@/.:-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#][^\s<>"'`\\]*)?/gi;
const TRAILING_PUNCTUATION = new Set(".,;:!?)]}>*_");
const MAX_NESTED_JSON_DEPTH = 4;

const withoutTrailingPunctuation = (text: string): string => {
  let end = text.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(text[end - 1]!)) end--;
  return text.slice(0, end);
};

/** The part of an address that must match, or null when it is not a web address. */
export const addressKey = (address: string): string | null => {
  const text = address.trim();
  if (!text || text.length > MAX_ADDRESS_CHARS) return null;
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  // The address as it goes on the wire, without the fragment (never sent).
  const hash = parsed.href.indexOf("#");
  const sent = hash < 0 ? parsed.href : parsed.href.slice(0, hash);
  const query = sent.indexOf("?");
  const beforeQuery = query < 0 ? sent : sent.slice(0, query);
  const fromQuery = query < 0 ? "" : sent.slice(query);
  return `${beforeQuery.endsWith("/") ? beforeQuery.slice(0, -1) : beforeQuery}${fromQuery}`;
};

const addKeysFromText = (text: string, into: Set<string>): void => {
  for (const pattern of [WITH_SCHEME, WITHOUT_SCHEME]) {
    for (const match of text.matchAll(pattern)) {
      const raw = match[0];
      if (raw.length > MAX_ADDRESS_CHARS) continue;
      // Both readings of "https://example.com/a)." are kept: each one stands in the text.
      for (const candidate of [raw, withoutTrailingPunctuation(raw)]) {
        const key = addressKey(candidate);
        if (key) into.add(key);
      }
    }
  }
};

/** The address fields of a search result (perplexity.ts): `citations` and `search_results[].url`. */
const collectSearchAddresses = (value: unknown, into: string[], depth = 0): void => {
  if (typeof value === "string") {
    // The result arrives as JSON inside a string, sometimes twice over.
    const trimmed = value.trim();
    if (depth < MAX_NESTED_JSON_DEPTH && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
      try {
        collectSearchAddresses(JSON.parse(trimmed), into, depth + 1);
      } catch {
        // not JSON: free text is not trusted
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSearchAddresses(item, into, depth);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.citations) || Array.isArray(record.search_results)) {
    for (const citation of Array.isArray(record.citations) ? record.citations : []) {
      if (typeof citation === "string") into.push(citation);
    }
    for (const result of Array.isArray(record.search_results) ? record.search_results : []) {
      const url = (result as { url?: unknown } | null)?.url;
      if (typeof url === "string") into.push(url);
    }
    return;
  }
  for (const item of Object.values(record)) collectSearchAddresses(item, into, depth);
};

type Message = { role?: unknown; content?: unknown };
type Part = { type?: unknown; text?: unknown; toolName?: unknown; output?: unknown };

/** Every address the person wrote or a web search returned in this conversation. */
export const knownAddressKeys = (messages: ReadonlyArray<unknown> | undefined): Set<string> => {
  const keys = new Set<string>();
  for (const message of (messages ?? []) as ReadonlyArray<Message>) {
    if (!message || typeof message !== "object") continue;
    if (message.role === "user") {
      if (typeof message.content === "string") {
        if (typedByThePerson(message.content)) addKeysFromText(message.content, keys);
      } else if (Array.isArray(message.content)) {
        for (const part of message.content as ReadonlyArray<Part>) {
          if (part?.type === "text" && typeof part.text === "string" && typedByThePerson(part.text)) addKeysFromText(part.text, keys);
        }
      }
      continue;
    }
    if (message.role === "tool" && Array.isArray(message.content)) {
      for (const part of message.content as ReadonlyArray<Part>) {
        if (part?.type !== "tool-result" || part.toolName !== SEARCH_TOOL_KEY) continue;
        const addresses: string[] = [];
        collectSearchAddresses(part.output, addresses);
        for (const address of addresses) {
          const key = addressKey(address);
          if (key) keys.add(key);
        }
      }
    }
  }
  return keys;
};

/** True when `address` was written by the person or returned by a web search in `messages`. */
export const isKnownAddress = (address: unknown, messages: ReadonlyArray<unknown> | undefined): boolean => {
  if (typeof address !== "string") return false;
  const key = addressKey(address);
  if (!key) return false;
  return knownAddressKeys(messages).has(key);
};
