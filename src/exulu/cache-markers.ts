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

export type CacheTarget = { modelId?: string; provider?: string };

const CACHE_CONTROL = { type: "ephemeral" } as const;

export function isClaudeModel(modelId: string | undefined, provider?: string): boolean {
  if (modelId && /claude/i.test(modelId)) return true;
  if (provider && /anthropic/i.test(provider)) return true;
  return false;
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
  if (!isClaudeModel(opts.modelId, opts.provider)) return () => undefined;
  return ({ messages }) => {
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    const last = messages[messages.length - 1] as Message;
    return { messages: [...messages.slice(0, -1), markMessage(last)] };
  };
}

/** The system prompt as handed to streamText: marked for Claude models, the plain string otherwise. */
export function systemForModel(system: string, target: CacheTarget): string | SystemModelMessage {
  if (!isClaudeModel(target.modelId, target.provider)) return system;
  return { role: "system", content: system, providerOptions: withMarker(undefined) as SystemModelMessage["providerOptions"] };
}
