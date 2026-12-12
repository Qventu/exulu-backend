// Spike: which request shape makes an Anthropic prompt-cache breakpoint reach
// the provider when calls go through @ai-sdk/openai-compatible -> LiteLLM?
//
// Each shape sends the same request twice (a ~5,000-token system text, one
// short user message). The pass criterion is the second call reporting cached
// input tokens that cover the system text.
//
//   A  marker as message-level providerOptions on the last message,
//      system passed as the plain `system` string
//   B  A, plus the system prompt passed as a SystemModelMessage (via the
//      `system` option) carrying the same provider option
//   C  marker on the last message's text PART (not the message),
//      system as in B
//   D  a tool step: system as in B, the last message is a tool result whose
//      tool-result part carries the marker
//
// Every call prints: the wire shape of the request (roles and non-content
// keys only, never text), the model the response reports, the SDK usage,
// the raw provider usage, and the x-litellm-response-cost header.
//
// Usage (env: REPRO_LITELLM_BASE_URL incl. /litellm/<tenant>, REPRO_LITELLM_KEY,
// REPRO_MODEL; the key is sent as the `exulu-api-key` header):
//   npx tsx scripts/repro-cache-markers.ts [--dry] [A] [B] [C] [D]
// --dry prints the wire shapes without calling the gateway.
import { randomUUID } from "node:crypto";
import { generateText, tool, type ModelMessage, type SystemModelMessage } from "ai";
import { z } from "zod";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

const MARKER = { openaiCompatible: { cache_control: { type: "ephemeral" } } };

const args = process.argv.slice(2);
const dry = args.includes("--dry");
const shapes = args.filter((a) => a !== "--dry");
const selected = shapes.length > 0 ? shapes : ["A", "B"];

const baseUrl = process.env.REPRO_LITELLM_BASE_URL;
const key = process.env.REPRO_LITELLM_KEY;
const modelId = process.env.REPRO_MODEL;
if (!dry && (!baseUrl || !key || !modelId)) {
  console.error("REPRO_LITELLM_BASE_URL, REPRO_LITELLM_KEY and REPRO_MODEL are required");
  process.exit(1);
}

function redact(text: string): string {
  let out = text;
  if (baseUrl) out = out.split(baseUrl).join("<base>");
  if (key) out = out.split(key).join("<key>");
  return out;
}

// Deterministic filler, roughly 5,000 tokens. A per-shape nonce in front keeps
// one shape's cache entry from serving the next shape's first call.
function systemText(nonce: string): string {
  const lines = [`Run ${nonce}. You are a terse assistant. The reference rules follow.`];
  for (let i = 1; i <= 180; i++) {
    lines.push(
      `Rule ${i}: when a request mentions item ${i * 7} of catalogue section ${i % 13}, answer with its code ${(i * 7919) % 100000}.`,
    );
  }
  return lines.join("\n");
}

// Roughly 1,500 tokens, so a breakpoint on the tool result is visible in the counts.
function toolResultText(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 55; i++) {
    lines.push(`Warehouse ${i}: part FST-2 batch ${(i * 4801) % 10000}, ${i % 9} units on shelf ${i * 3}.`);
  }
  return lines.join("\n");
}

function wireShape(body: unknown): unknown {
  const b = body as { model?: string; messages?: Array<Record<string, unknown>> };
  return (b.messages ?? []).map((m) => {
    const { role, content, ...rest } = m;
    const contentShape = Array.isArray(content)
      ? content.map((p: Record<string, unknown>) => {
          const { text: _t, ...partRest } = p;
          return partRest;
        })
      : typeof content;
    return { role, content: contentShape, ...rest };
  });
}

type Captured = { model?: string; usage?: unknown; cost?: string | null };

function makeFetch(captured: Captured): typeof fetch {
  return async (input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    console.log("  wire:", JSON.stringify(wireShape(body)));
    if (dry) throw new Error("dry run");
    const res = await fetch(input, init);
    captured.cost = res.headers.get("x-litellm-response-cost");
    try {
      const json = await res.clone().json();
      captured.model = json?.model;
      captured.usage = json?.usage;
    } catch {
      // non-JSON response; the SDK will surface the error
    }
    return res;
  };
}

function buildRequest(shape: string, nonce: string): { system: string | SystemModelMessage; messages: ModelMessage[] } {
  const text = systemText(nonce);
  const question = "Reply with the single word OK.";
  switch (shape) {
    case "A":
      return {
        system: text,
        messages: [{ role: "user", content: question, providerOptions: MARKER }],
      };
    case "B":
      return {
        system: { role: "system", content: text, providerOptions: MARKER },
        messages: [{ role: "user", content: question, providerOptions: MARKER }],
      };
    case "C":
      return {
        system: { role: "system", content: text, providerOptions: MARKER },
        messages: [{ role: "user", content: [{ type: "text", text: question, providerOptions: MARKER }] }],
      };
    case "D":
      // A tool step: the last message is a tool result, the marker sits on its part.
      return {
        system: { role: "system", content: text, providerOptions: MARKER },
        messages: [
          { role: "user", content: "Look up the stock of part FST-2, then reply with the single word OK." },
          {
            role: "assistant",
            content: [{ type: "tool-call", toolCallId: "call-1", toolName: "stock_lookup", input: { sku: "FST-2" } }],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "call-1",
                toolName: "stock_lookup",
                output: { type: "text", value: toolResultText() },
                providerOptions: MARKER,
              },
            ],
          },
        ],
      };
    default:
      throw new Error(`unknown shape ${shape}`);
  }
}

async function call(shape: string, nonce: string, n: number): Promise<void> {
  const captured: Captured = {};
  const provider = createOpenAICompatible({
    name: "litellm",
    baseURL: `${baseUrl ?? "http://dry.invalid"}/v1`,
    apiKey: "x",
    headers: { "exulu-api-key": key ?? "x" },
    fetch: makeFetch(captured),
  });
  const { system, messages } = buildRequest(shape, nonce);
  console.log(`shape ${shape} call ${n}`);
  try {
    const result = await generateText({
      model: provider(modelId ?? "dry"),
      system,
      messages,
      ...(shape === "D"
        ? { tools: { stock_lookup: tool({ description: "Looks up the stock of a part.", inputSchema: z.object({ sku: z.string() }) }) }, toolChoice: "none" as const }
        : {}),
      maxOutputTokens: 50,
      maxRetries: 0,
    });
    console.log("  response.modelId:", result.response.modelId, "| raw model:", captured.model);
    console.log("  sdk usage:", JSON.stringify(result.usage));
    console.log("  raw usage:", JSON.stringify(captured.usage));
    console.log("  x-litellm-response-cost:", captured.cost);
  } catch (err) {
    console.log("  error:", redact(err instanceof Error ? err.message : String(err)));
  }
}

async function main() {
  for (const shape of selected) {
    const nonce = randomUUID();
    await call(shape, nonce, 1);
    if (dry) continue;
    await call(shape, nonce, 2);
  }
}

main().catch((err) => {
  console.error(redact(err instanceof Error ? err.stack ?? err.message : String(err)));
  process.exit(1);
});
