import type { SystemModelMessage } from "ai";
import type { PrepareStepFn } from "./context-guard";

/**
 * Prompt-cache breakpoints for Claude models (Anthropic caches only up to an
 * explicit `cache_control` marker; Gemini caches implicitly and gets none).
 *
 * Where a marker must sit to reach the provider through
 * @ai-sdk/openai-compatible -> LiteLLM was measured with
 * scripts/repro-cache-markers.ts:
 * - the system prompt: a SystemModelMessage carrying the provider option;
 * - user and tool messages: on the content PART. The provider drops
 *   message-level options of a single-text user message and of every tool
 *   message;
 * - assistant messages: on the message (their parts are flattened into one
 *   string on the wire).
 *
 * The markers live only in the request of one step: they are added in
 * prepareStep, after everything else has shaped the step's messages, and are
 * never part of the UI messages that get stored.
 */

type ProviderOptions = Record<string, Record<string, unknown>>;
type Part = { type?: string; text?: string; providerOptions?: ProviderOptions };
type Message = { role?: string; content?: unknown; providerOptions?: ProviderOptions };

export type CacheTarget = { modelId?: string; provider?: string; /** The catalog's upstream model name (litellm_params.model). */ upstreamModel?: string };

const CACHE_CONTROL = { type: "ephemeral" } as const;

// Hosts that serve Anthropic models under the host's own provider name (the catalog says
// "bedrock" or "vertex_ai", the upstream model name says which model).
const ANTHROPIC_HOST = /^(bedrock|vertex_ai)/i;
// A router/auto alias may route or fall back to a non-Anthropic deployment: never marked.
// Matches an upstream such as "auto_router/..." and an alias named "...-auto" or "...router...".
const ROUTER_UPSTREAM = /^(auto_router|router)\//i;
const ROUTER_NAME = /(-auto|[-_/]router|^router)([-_/]|$)/i;

/**
 * Whether the model behind this request is an Anthropic model, which is the only kind that gets
 * cache markers: a marker sent to Gemini switches it to billed explicit caching.
 * The catalog provider decides when it is known; the model name is consulted only when it is not.
 * The LiteLLM catalog exposes no fallback list, so router aliases are recognised by name/upstream only.
 */
export function isClaudeModel(modelId: string | undefined, provider?: string, upstreamModel?: string): boolean {
  if (upstreamModel && ROUTER_UPSTREAM.test(upstreamModel)) return false;
  if (modelId && ROUTER_NAME.test(modelId)) return false;
  if (provider) {
    if (/anthropic/i.test(provider)) return true;
    return ANTHROPIC_HOST.test(provider) && !!upstreamModel && /anthropic|claude/i.test(upstreamModel);
  }
  return [modelId, upstreamModel].some((name) => !!name && /claude/i.test(name));
}

function withMarker(providerOptions: ProviderOptions | undefined): ProviderOptions {
  return {
    ...providerOptions,
    openaiCompatible: { ...providerOptions?.openaiCompatible, cache_control: CACHE_CONTROL },
  };
}

/** Index of the part a marker goes on, or -1 to mark the message itself. */
function markablePartIndex(message: Message): number {
  if (!Array.isArray(message.content)) return -1;
  const parts = message.content as Part[];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    // The SDK drops empty text parts and the provider skips approval responses.
    if (message.role === "user" && !(part?.type === "text" && part.text === "")) return i;
    if (message.role === "tool" && part?.type === "tool-result") return i;
  }
  return -1;
}

function markMessage(message: Message): Message {
  if (message.role === "user" && typeof message.content === "string") {
    return { ...message, content: [{ type: "text", text: message.content, providerOptions: withMarker(undefined) }] };
  }
  if (message.role === "user" || message.role === "tool") {
    const index = markablePartIndex(message);
    if (index !== -1) {
      const content = [...(message.content as Part[])];
      content[index] = { ...content[index], providerOptions: withMarker(content[index]!.providerOptions) };
      return { ...message, content };
    }
  }
  return { ...message, providerOptions: withMarker(message.providerOptions) };
}

/**
 * Marks the last message of each step for Claude models. Goes last in
 * composePrepareSteps so it sees the step's final messages.
 */
export function cacheMarkerStep(opts: CacheTarget): PrepareStepFn {
  if (!isClaudeModel(opts.modelId, opts.provider, opts.upstreamModel)) return () => undefined;
  return ({ messages }) => {
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    const last = messages[messages.length - 1] as Message;
    return { messages: [...messages.slice(0, -1), markMessage(last)] };
  };
}

/** The system prompt as handed to streamText: marked for Claude models, the plain string otherwise. */
export function systemForModel(system: string, target: CacheTarget): string | SystemModelMessage {
  if (!isClaudeModel(target.modelId, target.provider, target.upstreamModel)) return system;
  return { role: "system", content: system, providerOptions: withMarker(undefined) as SystemModelMessage["providerOptions"] };
}
