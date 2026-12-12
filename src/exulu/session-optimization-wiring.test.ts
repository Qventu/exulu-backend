/**
 * Session optimization wiring (Stage 2a). Absent and OPTIMIZATION_OFF give the same bytes. An
 * enabled optimization changes the request only where a measure acts: the search result cap
 * (task 5) leaves hits out of the search result the model sees, never out of the stored message.
 *
 * The chat route itself is a closure no test builds, so its wiring is asserted against its text
 * (the approach chat-route-wiring.test.ts takes), and so is the routine caller in ee/workers.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

jest.mock("@SRC/postgres/client.ts", () => ({
  postgresClient: async () => ({ db: { from: () => ({}) } }),
}));
jest.mock("./resolve-session-project", () => ({ resolveSessionProject: async () => null }));
jest.mock("./task-description.ts", () => ({ setSessionCurrentTask: async () => undefined }));
jest.mock("./routines/routine-handle", () => ({ resolveRoutineHandleFactory: async () => undefined }));
jest.mock("./session-file-listing", () => ({
  ...jest.requireActual("./session-file-listing"),
  loadSessionFileListing: async () => undefined,
}));
jest.mock("./memory/recall", () => ({
  recallMemories: async () => ({ collector: undefined, memoryItems: undefined, promptBlock: undefined, followUp: undefined }),
}));
// What the stubbed knowledge_search tool returns as its serialized result (a test sets it).
let mockSearchResult: string | undefined;
jest.mock("@SRC/templates/tools/convert-exulu-tools-to-ai-sdk-tools.ts", () => {
  const { tool } = jest.requireActual("ai");
  const { z } = jest.requireActual("zod");
  return {
    // The real model-output builder, so the hooks generateStream passes take effect.
    convertExuluToolsToAiSdkTools: async (...args: unknown[]) => {
      const { buildToolModelOutput } = jest.requireActual("@SRC/templates/tools/convert-exulu-tools-to-ai-sdk-tools.ts");
      return {
        knowledge_search: tool({
          description: "Searches the knowledge base.",
          inputSchema: z.object({ query: z.string() }),
          execute: async () => (mockSearchResult === undefined ? { ok: true } : { result: mockSearchResult }),
          toModelOutput: buildToolModelOutput({ id: "agentic_context_search" }, args[args.length - 1]),
        }),
      };
    },
  };
});

import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import type { UIMessage } from "ai";
import { generateStream } from "./generate-stream";
import { DEFAULT_MEASURES } from "@EE/session-optimization/measures";
import { OPTIMIZATION_OFF, type ResolvedOptimization } from "@EE/session-optimization/resolve";

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const reply = [
  { type: "stream-start", warnings: [] },
  { type: "text-start", id: "t0" },
  { type: "text-delta", id: "t0", delta: "Done." },
  { type: "text-end", id: "t0" },
  { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
];

const history: UIMessage[] = [
  { id: "u1", role: "user", parts: [{ type: "text", text: "What is the warranty on the FST-2?" }] },
  {
    id: "a1",
    role: "assistant",
    parts: [
      {
        type: "tool-knowledge_search",
        toolCallId: "call-1",
        state: "output-available",
        input: { query: "FST-2 warranty" },
        output: {
          result: JSON.stringify({
            chunks: Array.from({ length: 6 }, (_, i) => ({
              chunk_id: `c${i}`,
              chunk_index: i,
              item_name: "FST-2 handbook",
              rerank_score: 1 - i * 0.1,
              chunk_content: `Hit ${i}: The FST-2 carries a 24 month warranty. `.padEnd(800, "."),
            })),
          }),
        },
      },
      { type: "text", text: "It is 24 months." },
    ],
  },
];

const ENABLED: ResolvedOptimization = { enabled: true, measures: DEFAULT_MEASURES, source: "instance" };

const promptFor = async (optimization?: ResolvedOptimization) => {
  const model = new MockLanguageModelV3({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: reply as never }) }),
  });
  const result = await generateStream({
    user: { id: 7, role: { id: "r1" } } as any,
    message: { id: "u2", role: "user", parts: [{ type: "text", text: "And for wear parts?" }] },
    previousMessages: history,
    languageModel: model,
    ...(optimization ? { optimization } : {}),
  });
  const reader = result.stream.toUIMessageStream({ originalMessages: result.originalMessages }).getReader();
  while (!(await reader.read()).done) {
    /* drain */
  }
  expect(model.doStreamCalls).toHaveLength(1);
  return model.doStreamCalls[0]!.prompt;
};

describe("generateStream: the optimization argument", () => {
  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("sends the same prompt with no argument and with OPTIMIZATION_OFF", async () => {
    const absent = await promptFor();
    const off = await promptFor(OPTIMIZATION_OFF);

    // The fixture really carries the search result, so the comparison covers it.
    expect(JSON.stringify(absent)).toContain("24 month warranty");
    expect(JSON.stringify(absent)).not.toContain("omitted_hits");
    expect(off).toEqual(absent);
    expect(JSON.stringify(off)).toBe(JSON.stringify(absent));
  });

  it("an enabled optimization whose cap the result fits leaves the prompt as it was", async () => {
    expect(JSON.stringify(await promptFor(ENABLED))).toBe(JSON.stringify(await promptFor()));
  });

  it("an enabled optimization with a small cap leaves hits out of the prompt, not out of the stored message", async () => {
    const before = JSON.stringify(history);
    const small: ResolvedOptimization = {
      enabled: true,
      measures: { ...DEFAULT_MEASURES, search_result_cap_tokens: 500 },
      source: "instance",
    };
    const absent = JSON.stringify(await promptFor());
    const capped = JSON.stringify(await promptFor(small));
    expect(capped).not.toBe(absent);
    expect(capped).toContain("omitted_hits");
    expect(capped).toContain("lower-ranked hits were left out to save tokens");
    expect(capped).toContain("Hit 0:");
    expect(capped).not.toContain("Hit 5:");
    expect(JSON.stringify(history)).toBe(before);
  });
});

const hitText = (i: number) => `Hit ${i}: The FST-2 carries a 24 month warranty. `.padEnd(800, ".");
const searchResult = (contents: string[], idPrefix: string) =>
  JSON.stringify({
    chunks: contents.map((chunk_content, i) => ({ chunk_id: `${idPrefix}${i}`, chunk_index: i, item_name: "FST-2 handbook", rerank_score: 1 - i * 0.1, chunk_content })),
  });

const STEP_1 = [
  { type: "stream-start", warnings: [] },
  { type: "tool-call", toolCallId: "call-2", toolName: "knowledge_search", input: JSON.stringify({ query: "wear parts" }) },
  { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: USAGE },
];

const withoutProviderOptions = (message: unknown) =>
  JSON.stringify(message, (key, value) => (key === "providerOptions" ? undefined : value));

/** Runs one turn whose first step searches; returns the model and the drained result. */
const runSearchTurn = async (optimization: ResolvedOptimization, previousMessages: UIMessage[], text: string) => {
  let call = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: (call++ === 0 ? STEP_1 : reply) as never }) }),
  });
  const result = await generateStream({
    user: { id: 7, role: { id: "r1" } } as any,
    message: { id: "u2", role: "user", parts: [{ type: "text", text }] },
    previousMessages,
    languageModel: model,
    optimization,
  });
  const reader = result.stream.toUIMessageStream({ originalMessages: result.originalMessages }).getReader();
  while (!(await reader.read()).done) {
    /* drain */
  }
  return { model, result };
};

const toolMessageOf = (prompt: any[], index: number) => prompt.filter((m) => m.role === "tool")[index];

describe("generateStream: repeated search hits", () => {
  const NEW_RESULT = searchResult([hitText(1), "A new hit about wear parts. ".padEnd(800, "-"), hitText(0)], "n");
  const dedupeOn: ResolvedOptimization = { enabled: true, measures: { ...DEFAULT_MEASURES, dedupe_search_hits: true }, source: "instance" };
  const dedupeOff: ResolvedOptimization = { enabled: true, measures: { ...DEFAULT_MEASURES, dedupe_search_hits: false }, source: "instance" };

  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    mockSearchResult = NEW_RESULT;
  });
  afterEach(() => {
    mockSearchResult = undefined;
    jest.restoreAllMocks();
  });

  it("measure off: the second search result is sent whole", async () => {
    const { model } = await runSearchTurn(dedupeOff, history, "And for wear parts?");
    expect(model.doStreamCalls).toHaveLength(2);
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).not.toContain("same_as");
    expect(JSON.stringify(toolMessageOf(model.doStreamCalls[1]!.prompt, 1))).toContain("Hit 0:");
  });

  it("measure on: the repeats in the second search point at the first search", async () => {
    const before = JSON.stringify(history);
    const { model } = await runSearchTurn(dedupeOn, history, "And for wear parts?");
    const [step1, step2] = model.doStreamCalls.map((c) => c.prompt);

    expect(JSON.stringify(step1)).not.toContain("same_as");
    const second = JSON.stringify(toolMessageOf(step2!, 1));
    expect(second).toContain("hit 2 of search 1 in this conversation");
    expect(second).toContain("hit 1 of search 1 in this conversation");
    expect(second).toContain("A new hit about wear parts.");
    expect(second).not.toContain("Hit 0:");
    // The first search stays whole, and the stored history is untouched.
    expect(JSON.stringify(toolMessageOf(step2!, 0))).toContain("Hit 5:");
    expect(JSON.stringify(history)).toBe(before);
  });

  it("measure on: what step 1 already sent is identical in step 2, and the ledger counts the saving per step", async () => {
    const { model, result } = await runSearchTurn(dedupeOn, history, "And for wear parts?");
    const [step1, step2] = model.doStreamCalls.map((c) => c.prompt);
    expect(step2!.slice(0, step1!.length).map(withoutProviderOptions)).toEqual(step1!.map(withoutProviderOptions));

    const { slimRetrievalOutput } = jest.requireActual("@EE/agentic-retrieval/model-output");
    const whole = slimRetrievalOutput(NEW_RESULT).text;
    const sent = (toolMessageOf(step2!, 1).content[0].output as { value: string }).value;
    const expectedTokens = Math.ceil((whole.length - sent.length) / 4);
    expect(expectedTokens).toBeGreaterThan(0);
    // Step 1 had nothing to replace (0), step 2 replaced: counted once, for the one step it applied.
    expect(result.ledger.snapshot(true).saved.dedupe_search_hits).toBe(expectedTokens);
  });

  it("measure on: the next turn sends the same bytes for the history of this one", async () => {
    const turn1 = await runSearchTurn(dedupeOn, history, "And for wear parts?");
    const sentTurn1 = turn1.model.doStreamCalls[1]!.prompt;

    const stored: UIMessage[] = [
      ...history,
      { id: "u2", role: "user", parts: [{ type: "text", text: "And for wear parts?" }] },
      {
        id: "a2",
        role: "assistant",
        parts: [
          { type: "tool-knowledge_search", toolCallId: "call-2", state: "output-available", input: { query: "wear parts" }, output: { result: NEW_RESULT } },
          { type: "text", text: "Done." },
        ],
      },
    ];
    const turn2 = await runSearchTurn(dedupeOn, stored, "Anything else?");
    const sentTurn2 = turn2.model.doStreamCalls[0]!.prompt;

    // The tool results are what the measure rewrites; everything around them (turn-context blocks of
    // earlier user messages, the assistant text) follows the existing replay rules, not this measure.
    const toolResults = (prompt: any[]) => prompt.filter((m) => m.role === "tool").map(withoutProviderOptions);
    const a = toolResults(sentTurn1);
    const b = toolResults(sentTurn2);
    expect(a).toHaveLength(2);
    expect(b).toEqual(a);
    expect(a.join("")).toContain("same_as");
  });
});

const read = (...path: string[]): string => readFileSync(join(__dirname, "..", "..", ...path), "utf8");

describe("chat route wiring", () => {
  const routes = read("src", "exulu", "routes.ts");

  it("resolves the optimization once per turn from licence, instance and agent setting", () => {
    expect(routes).toContain("licensed: sessionOptimizationLicensed(),");
    expect(routes).toContain("instance: await getInstanceSetting(),");
    expect(routes).toContain("agent: parseAgentSetting(agent.session_optimization),");
    expect(routes.split("resolveOptimization({").length - 1).toBe(1);
  });

  it("falls back to off when resolving fails", () => {
    expect(routes).toContain("let optimization: ResolvedOptimization = OPTIMIZATION_OFF;");
  });

  it("passes the resolved optimization to generateStream and its enabled flag to the turn metadata", () => {
    expect(routes).toMatch(/modelUpstream: catalogEntry\?\.upstream_model \?\? undefined,\s+optimization,\s+\}\);/);
    expect(routes).toContain("snapshotSafely(result.ledger, optimization.enabled)");
  });

  it("leaves the routine caller untouched", () => {
    const workers = read("ee", "workers.ts");
    const call = workers.slice(workers.indexOf("await generateStream({"));
    expect(call.slice(0, call.indexOf("});"))).not.toContain("optimization");
  });
});
