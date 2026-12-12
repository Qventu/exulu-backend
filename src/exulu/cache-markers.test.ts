import { cacheMarkerStep, isClaudeModel, systemForModel } from "./cache-markers";

const MARKER = { type: "ephemeral" };

const u1: any = { role: "user", content: [{ type: "text", text: "Is the FST-2 in stock?" }] };
const a1: any = {
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: "c1", toolName: "stock_lookup", input: { sku: "FST-2" } }],
};
const t1: any = {
  role: "tool",
  content: [
    { type: "tool-result", toolCallId: "c1", toolName: "stock_lookup", output: { type: "json", value: { inStock: 3 } } },
  ],
};

const lastPart = (message: any) => message.content[message.content.length - 1];

// [model id, catalog provider, upstream model name, expected]
test.each([
  // Unknown provider: the name decides.
  ["claude-sonnet-5", undefined, undefined, true],
  ["vertex_ai/claude-opus-5", undefined, undefined, true],
  ["fast-model", undefined, undefined, false],
  ["vertex-gemini-3.8-flash", undefined, undefined, false],
  [undefined, undefined, undefined, false],
  // A known provider decides alone.
  ["fast-model", "anthropic", undefined, true],
  ["fast-model", "vertex_ai-anthropic_models", undefined, true],
  ["claude-sonnet-5", "openai", undefined, false],
  ["claude-sonnet-5", "vertex_ai", "claude-sonnet-5", true],
  ["fast-model", "bedrock", "anthropic.claude-sonnet-5", true],
  ["claude-sonnet-5", "vertex_ai", "gemini-3.8-flash", false],
  // A router alias is never marked: it may fall back to a non-Anthropic deployment.
  ["claude-auto", "vertex_ai", "gemini-3.8-flash", false],
  ["claude-auto", undefined, undefined, false],
  ["claude-auto", "anthropic", "auto_router/claude", false],
])("isClaudeModel(%s, %s, %s) is %s", (id, provider, upstream, expected) => {
  expect(isClaudeModel(id, provider, upstream)).toBe(expected);
});

test("the upstream name reaches the step and the system prompt", async () => {
  const target = { modelId: "fast-model", provider: "bedrock", upstreamModel: "anthropic.claude-sonnet-5" };
  expect(await cacheMarkerStep(target)({ stepNumber: 0, messages: [u1] })).toBeDefined();
  expect(systemForModel("s", target)).toMatchObject({ role: "system" });
  expect(await cacheMarkerStep({ ...target, upstreamModel: "gemini-3.8-flash" })({ stepNumber: 0, messages: [u1] })).toBeUndefined();
});

test("non-Claude model: the step returns undefined", async () => {
  expect(await cacheMarkerStep({ modelId: "vertex-gemini-3.8-flash" })({ stepNumber: 0, messages: [u1] })).toBeUndefined();
});

test("Claude without messages: the step returns undefined", async () => {
  expect(await cacheMarkerStep({ modelId: "claude-sonnet-5" })({ stepNumber: 0, messages: [] })).toBeUndefined();
});

// The marker goes on the tool-result PART: @ai-sdk/openai-compatible reads only the
// part's providerOptions for tool messages (spike, scripts/repro-cache-markers.ts).
test("Claude: the last message carries the marker, earlier messages are the same objects", async () => {
  const out: any = await cacheMarkerStep({ modelId: "claude-sonnet-5" })({ stepNumber: 0, messages: [u1, a1, t1] });
  expect(out.messages).toHaveLength(3);
  expect(out.messages[0]).toBe(u1);
  expect(out.messages[1]).toBe(a1);
  expect(out.messages[2]).not.toBe(t1);
  expect(lastPart(out.messages[2]).providerOptions.openaiCompatible.cache_control).toEqual(MARKER);
  expect(lastPart(out.messages[2]).output).toEqual(t1.content[0].output);
  // The input is never mutated.
  expect(t1.providerOptions).toBeUndefined();
  expect(t1.content[0].providerOptions).toBeUndefined();
});

test("Claude: a user message with string content becomes one marked text part", async () => {
  const out: any = await cacheMarkerStep({ modelId: "claude-sonnet-5" })({
    stepNumber: 0,
    messages: [{ role: "user", content: "Hello" }],
  });
  expect(out.messages[0].content).toEqual([
    { type: "text", text: "Hello", providerOptions: { openaiCompatible: { cache_control: MARKER } } },
  ]);
});

test("Claude: a user message marks its last non-empty part and keeps the other parts", async () => {
  const image = { type: "image", image: "aGVsbG8=", mediaType: "image/png" };
  const user = { role: "user", content: [{ type: "text", text: "Look" }, image, { type: "text", text: "" }] };
  const out: any = await cacheMarkerStep({ provider: "anthropic", modelId: "fast-model" })({ stepNumber: 1, messages: [user] });
  expect(out.messages[0].content[0]).toBe(user.content[0]);
  expect(out.messages[0].content[1]).toEqual({ ...image, providerOptions: { openaiCompatible: { cache_control: MARKER } } });
  expect(out.messages[0].content[2]).toBe(user.content[2]);
  expect(out.messages[0].providerOptions).toBeUndefined();
});

test("Claude: existing provider options on the marked part are kept", async () => {
  const user = {
    role: "user",
    content: [{ type: "text", text: "Hi", providerOptions: { openaiCompatible: { foo: 1 }, google: { bar: 2 } } }],
  };
  const out: any = await cacheMarkerStep({ modelId: "claude-sonnet-5" })({ stepNumber: 0, messages: [user] });
  expect(out.messages[0].content[0].providerOptions).toEqual({
    openaiCompatible: { foo: 1, cache_control: MARKER },
    google: { bar: 2 },
  });
});

test("Claude: an assistant message is marked on the message, its parts untouched", async () => {
  const assistant = { role: "assistant", content: [{ type: "text", text: "Three." }] };
  const out: any = await cacheMarkerStep({ modelId: "claude-sonnet-5" })({ stepNumber: 0, messages: [u1, assistant] });
  expect(out.messages[1].providerOptions).toEqual({ openaiCompatible: { cache_control: MARKER } });
  expect(out.messages[1].content).toBe(assistant.content);
});

test("Claude: a tool message marks its last tool-result, not a trailing approval response", async () => {
  const tool = {
    role: "tool",
    content: [
      t1.content[0],
      { type: "tool-approval-response", approvalId: "a1", approved: true },
    ],
  };
  const out: any = await cacheMarkerStep({ modelId: "claude-sonnet-5" })({ stepNumber: 0, messages: [tool] });
  expect(out.messages[0].content[0].providerOptions).toEqual({ openaiCompatible: { cache_control: MARKER } });
  expect(out.messages[0].content[1]).toBe(tool.content[1]);
});

describe("systemForModel", () => {
  test("Claude: the system prompt becomes a system message with the marker", () => {
    expect(systemForModel("You are helpful.", { modelId: "claude-sonnet-5" })).toEqual({
      role: "system",
      content: "You are helpful.",
      providerOptions: { openaiCompatible: { cache_control: MARKER } },
    });
  });

  test("other models: the system prompt stays the same string", () => {
    expect(systemForModel("You are helpful.", { modelId: "vertex-gemini-3.8-flash" })).toBe("You are helpful.");
  });
});
