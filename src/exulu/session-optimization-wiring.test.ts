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
// Results returned by successive searches before falling back to mockSearchResult.
const mockSearchQueue: string[] = [];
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
          execute: async () =>
            mockSearchQueue.length > 0
              ? { result: mockSearchQueue.shift() }
              : mockSearchResult === undefined
                ? { ok: true }
                : { result: mockSearchResult },
          // `hooks` is the 24th positional parameter (index 23); sidekickContext follows it.
          toModelOutput: buildToolModelOutput({ id: "agentic_context_search" }, args[23]),
        }),
      };
    },
  };
});

// Lets one case make the shortening step throw; every other case runs the real function.
let mockCollapseThrows = false;
jest.mock("@EE/session-optimization/collapse-old-tool-outputs", () => {
  const actual = jest.requireActual("@EE/session-optimization/collapse-old-tool-outputs");
  return {
    ...actual,
    collapseOldToolOutputs: (...args: unknown[]) => {
      if (mockCollapseThrows) throw new Error("collapse failed");
      return actual.collapseOldToolOutputs(...args);
    },
  };
});

import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import type { UIMessage } from "ai";
import { generateStream } from "./generate-stream";
import { DEFAULT_MEASURES } from "@EE/session-optimization/measures";
import { OPTIMIZATION_OFF, type ResolvedOptimization } from "@EE/session-optimization/resolve";
import { COLLAPSE_NOTE } from "@EE/session-optimization/collapse-old-tool-outputs";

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
    // Dedupe is off here: it tags every hit, which changes the bytes by design (tested below).
    const capOnly: ResolvedOptimization = { ...ENABLED, measures: { ...DEFAULT_MEASURES, dedupe_search_hits: false } };
    expect(JSON.stringify(await promptFor(capOnly))).toBe(JSON.stringify(await promptFor()));
  });

  it("an enabled optimization with default measures does not cap the search result", async () => {
    const capOnlyDefaults: ResolvedOptimization = { ...ENABLED, measures: { ...DEFAULT_MEASURES, dedupe_search_hits: false } };
    const prompt = JSON.stringify(await promptFor({ ...capOnlyDefaults, measures: { ...capOnlyDefaults.measures, search_result_cap_tokens: 5000 } }));
    expect(prompt).not.toContain("omitted_hits");
    expect(prompt).toContain("Hit 5:");
  });

  it("an enabled optimization with the cap switched on and a small budget leaves hits out of the prompt, not out of the stored message", async () => {
    const before = JSON.stringify(history);
    const small: ResolvedOptimization = {
      enabled: true,
      measures: { ...DEFAULT_MEASURES, search_result_cap_enabled: true, search_result_cap_tokens: 500 },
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

const toolCallStep = (n: number) => [
  { type: "stream-start", warnings: [] },
  { type: "tool-call", toolCallId: `call-${n}`, toolName: "knowledge_search", input: JSON.stringify({ query: `wear parts ${n}` }) },
  { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: USAGE },
];

const withoutProviderOptions = (message: unknown) =>
  JSON.stringify(message, (key, value) => (key === "providerOptions" ? undefined : value));

/**
 * Runs one turn whose first `searches` steps each call the search tool and whose next step answers.
 * Returns the model, the drained result and the response message the UI stream persisted.
 */
const runSearchTurn = async (
  optimization: ResolvedOptimization,
  previousMessages: UIMessage[],
  text: string,
  opts: { searches?: number; contextWindow?: number; firstCall?: number } = {},
) => {
  const { searches = 1, contextWindow, firstCall = 2 } = opts;
  let call = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => {
      const i = call++;
      return { stream: simulateReadableStream({ chunks: (i < searches ? toolCallStep(firstCall + i) : reply) as never }) };
    },
  });
  const result = await generateStream({
    user: { id: 7, role: { id: "r1" } } as any,
    message: { id: `u${firstCall}`, role: "user", parts: [{ type: "text", text }] },
    previousMessages,
    languageModel: model,
    optimization,
    ...(contextWindow ? { contextWindow } : {}),
  });
  let responseMessage: UIMessage | undefined;
  const reader = result.stream
    .toUIMessageStream({
      originalMessages: result.originalMessages,
      onFinish: ({ responseMessage: r }) => {
        responseMessage = r;
      },
    })
    .getReader();
  while (!(await reader.read()).done) {
    /* drain */
  }
  return { model, result, responseMessage: responseMessage! };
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
    mockSearchQueue.length = 0;
    jest.restoreAllMocks();
  });

  it("measure off: every prompt of the turn is deep-equal to the one without any optimization", async () => {
    const baseline = await runSearchTurn(OPTIMIZATION_OFF, history, "And for wear parts?");
    const off = await runSearchTurn(dedupeOff, history, "And for wear parts?");
    expect(off.model.doStreamCalls).toHaveLength(2);
    const prompts = (m: MockLanguageModelV3) => m.doStreamCalls.map((c) => c.prompt);
    expect(prompts(off.model)).toEqual(prompts(baseline.model));
    expect(JSON.stringify(prompts(off.model))).toBe(JSON.stringify(prompts(baseline.model)));
    // The fixture really repeats a hit, so the comparison covers what the measure would change.
    expect(JSON.stringify(toolMessageOf(prompts(off.model)[1]!, 1))).toContain("Hit 0:");
  });

  it("measure on: repeats name the earlier hit by its tag; every hit is tagged; stored history untouched", async () => {
    const before = JSON.stringify(history);
    const { model } = await runSearchTurn(dedupeOn, history, "And for wear parts?");
    const [step1, step2] = model.doStreamCalls.map((c) => c.prompt);

    const first = JSON.parse(toolMessageOf(step1!, 0).content[0].output.value).chunks;
    const second = JSON.parse(toolMessageOf(step2!, 1).content[0].output.value).chunks;
    expect(first.every((c: any) => Object.keys(c)[0] === "hit_ref")).toBe(true);
    // Hits 1 and 0 of the first search come back in the second one.
    expect(second[0]).toMatchObject({ same_as: first[1].hit_ref, chunk_id: "n0" });
    expect(second[2]).toMatchObject({ same_as: first[0].hit_ref, chunk_id: "n2" });
    expect(second[1].chunk_content).toContain("A new hit about wear parts.");
    expect(second[1].hit_ref).toMatch(/^h[0-9a-f]{8}$/);
    expect(JSON.stringify(toolMessageOf(step2!, 1))).not.toContain("Hit 0:");
    expect(JSON.stringify(history)).toBe(before);
  });

  it("measure on: what step 1 already sent is identical in step 2, and the ledger nets the saving per step", async () => {
    const { model, result } = await runSearchTurn(dedupeOn, history, "And for wear parts?");
    const [step1, step2] = model.doStreamCalls.map((c) => c.prompt);
    expect(step2!.slice(0, step1!.length).map(withoutProviderOptions)).toEqual(step1!.map(withoutProviderOptions));

    const { slimRetrievalOutput } = jest.requireActual("@EE/agentic-retrieval/model-output");
    const whole = slimRetrievalOutput(NEW_RESULT).text;
    const sent = (toolMessageOf(step2!, 1).content[0].output as { value: string }).value;
    const histWhole = slimRetrievalOutput((history[1]!.parts[0] as any).output.result).text;
    const histSent = (toolMessageOf(step2!, 0).content[0].output as { value: string }).value;
    // Net: bytes removed from the repeats minus the tags added to every hit, in both results.
    const net = Math.max(0, whole.length - sent.length + (histWhole.length - histSent.length));
    expect(net).toBeGreaterThan(0);
    // Step 1 sent only the history (a tag cost, no saving: 0); step 2 saved the net amount.
    expect(result.ledger.snapshot(true).saved.dedupe_search_hits).toBe(Math.ceil(net / 4));
  });

  it("measure on: a repeat of a hit the context guard collapsed stays whole", async () => {
    // Window small enough that the third search result pushes the first one out (collapsed).
    mockSearchQueue.push(
      searchResult(["Alpha. ".padEnd(800, "a"), "Beta. ".padEnd(800, "b")], "s2-"),
      searchResult([hitText(2), "Gamma. ".padEnd(800, "g")], "s3-"),
    );
    const { model } = await runSearchTurn(dedupeOn, history, "And for wear parts?", { searches: 2, contextWindow: 3000 });
    expect(model.doStreamCalls).toHaveLength(3);
    const last = model.doStreamCalls[2]!.prompt;
    const text = JSON.stringify(last);
    expect(text).toContain("older tool output collapsed");
    expect(JSON.stringify(toolMessageOf(last, 0))).toContain("collapsed");
    const third = JSON.stringify(toolMessageOf(last, 2));
    expect(third).toContain("Hit 2:");
    expect(third).not.toContain("same_as");
  });

  it("measure on: the next turn sends the turn-1 prompt as its own prefix, byte for byte", async () => {
    const turn1 = await runSearchTurn(dedupeOn, history, "And for wear parts?");
    const sentTurn1 = turn1.model.doStreamCalls[1]!.prompt.map(withoutProviderOptions);
    expect(sentTurn1.join("")).toContain("same_as");

    // Stored the way production persists it: the turn's messages (with metadata.turnContext) plus the response.
    const stored = [...turn1.result.originalMessages, turn1.responseMessage];
    const turn2 = await runSearchTurn(dedupeOn, stored, "Anything else?", { searches: 0, firstCall: 3 });
    const sentTurn2 = turn2.model.doStreamCalls[0]!.prompt.map(withoutProviderOptions);
    expect(sentTurn2.slice(0, sentTurn1.length)).toEqual(sentTurn1);
  });
});

describe("generateStream: old tool outputs", () => {
  // Seven finished turns, each with one big search result; the eighth is the turn under test.
  const longHistory: UIMessage[] = Array.from({ length: 7 }, (_, i): UIMessage[] => [
    { id: `lu${i}`, role: "user", parts: [{ type: "text", text: `Question ${i + 1}?` }] },
    {
      id: `la${i}`,
      role: "assistant",
      parts: [
        {
          type: "tool-knowledge_search",
          toolCallId: `lcall-${i}`,
          state: "output-available",
          input: { query: `q${i}` },
          output: {
            result: JSON.stringify({
              chunks: Array.from({ length: 4 }, (_, j) => ({
                chunk_id: `t${i}c${j}`,
                chunk_index: j,
                item_name: "FST-2 handbook",
                rerank_score: 1 - j * 0.1,
                chunk_content: `Turn ${i + 1} hit ${j}: `.padEnd(800, "."),
              })),
            }),
          },
        },
        { type: "text", text: `Answer ${i + 1}.` },
      ],
    },
  ]).flat();
  const on: ResolvedOptimization = {
    enabled: true,
    measures: { ...DEFAULT_MEASURES, dedupe_search_hits: false, old_tool_outputs_enabled: true, old_tool_outputs_turns: 3 },
    source: "instance",
  };
  const noteCount = (prompt: unknown) => JSON.stringify(prompt).split(COLLAPSE_NOTE).length - 1;

  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    mockCollapseThrows = false;
    jest.restoreAllMocks();
  });

  it("measure on: turns 1 to 3 are shortened for the model and the ledger records the saving", async () => {
    const { model, result } = await runSearchTurn(on, longHistory, "And now?", { searches: 0 });
    const prompt = model.doStreamCalls[0]!.prompt;
    const tools = prompt.filter((m: any) => m.role === "tool");
    expect(tools).toHaveLength(7);
    expect(tools.map((m) => JSON.stringify(m).includes(COLLAPSE_NOTE))).toEqual([true, true, true, false, false, false, false]);
    expect(JSON.stringify(prompt)).toContain("Turn 7 hit 3:");
    expect(result.ledger.snapshot(true).saved.old_tool_outputs).toBeGreaterThan(0);
  });

  it("the stored UI messages keep the full outputs", async () => {
    const before = JSON.stringify(longHistory);
    const { result } = await runSearchTurn(on, longHistory, "And now?", { searches: 0 });
    expect(JSON.stringify(longHistory)).toBe(before);
    const stored = JSON.stringify(result.originalMessages);
    expect(stored).toContain("Turn 1 hit 3:");
    expect(stored).not.toContain(COLLAPSE_NOTE);
  });

  it("switch off, unlicensed or measure off: the prompt is the one without the measure", async () => {
    const baseline = await runSearchTurn(OPTIMIZATION_OFF, longHistory, "And now?", { searches: 0 });
    const reference = baseline.model.doStreamCalls[0]!.prompt;
    expect(noteCount(reference)).toBe(0);
    const measureOff: ResolvedOptimization = { ...on, measures: { ...on.measures, old_tool_outputs_enabled: false } };
    const switchedOff: ResolvedOptimization = { ...on, enabled: false, source: "off" };
    for (const optimization of [OPTIMIZATION_OFF, switchedOff, measureOff]) {
      const run = await runSearchTurn(optimization, longHistory, "And now?", { searches: 0 });
      expect(JSON.stringify(run.model.doStreamCalls[0]!.prompt)).toBe(JSON.stringify(reference));
      expect(run.result.ledger.snapshot(true).saved.old_tool_outputs ?? 0).toBe(0);
    }
  });

  it("with dedupe and shortening both on, a shortened hit is never the target of a reference and the ledger records both", async () => {
    // The same hit opens every turn's search result, so later turns repeat it.
    const sharedHit = "Shared hit: The FST-2 carries a 24 month warranty. ".padEnd(800, ".");
    const repeating: UIMessage[] = longHistory.map((m) => {
      if (m.role !== "assistant") return m;
      const part = m.parts[0] as any;
      const chunks = JSON.parse(part.output.result).chunks;
      chunks[0] = { ...chunks[0], chunk_content: sharedHit };
      return { ...m, parts: [{ ...part, output: { result: JSON.stringify({ chunks }) } }, m.parts[1]!] } as UIMessage;
    });
    const both: ResolvedOptimization = { ...on, measures: { ...on.measures, dedupe_search_hits: true } };
    const { model, result } = await runSearchTurn(both, repeating, "And now?", { searches: 0 });
    const tools = model.doStreamCalls[0]!.prompt.filter((m: any) => m.role === "tool");
    const chunksOf = (m: any): any[] => JSON.parse(m.content[0].output.value).chunks;
    const shortened = tools.slice(0, 3).flatMap(chunksOf);
    const recent = tools.slice(3).flatMap(chunksOf);
    expect(shortened.length).toBeGreaterThan(0);
    expect(shortened.every((c) => c.collapsed === true)).toBe(true);
    // Later turns do repeat the shared hit, and every reference names a hit that was sent whole.
    const references = recent.filter((c) => typeof c.same_as === "string");
    expect(references.length).toBeGreaterThan(0);
    const wholeTags = new Set(recent.filter((c) => typeof c.chunk_content === "string").map((c) => c.hit_ref));
    const shortenedTags = new Set(shortened.map((c) => c.hit_ref).filter(Boolean));
    for (const ref of references) {
      expect(wholeTags.has(ref.same_as)).toBe(true);
      expect(shortenedTags.has(ref.same_as)).toBe(false);
    }
    const saved = result.ledger.snapshot(true).saved;
    expect(saved.old_tool_outputs).toBeGreaterThan(0);
    expect(saved.dedupe_search_hits).toBeGreaterThan(0);
  });

  it("a shortening step that throws leaves the turn running with the full outputs, one log line", async () => {
    mockCollapseThrows = true;
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const baseline = await runSearchTurn(OPTIMIZATION_OFF, longHistory, "And now?", { searches: 0 });
    const run = await runSearchTurn(on, longHistory, "And now?", { searches: 0 });
    expect(run.model.doStreamCalls).toHaveLength(1);
    expect(JSON.stringify(run.model.doStreamCalls[0]!.prompt)).toBe(JSON.stringify(baseline.model.doStreamCalls[0]!.prompt));
    expect(run.result.ledger.snapshot(true).saved.old_tool_outputs ?? 0).toBe(0);
    expect(errorLog).toHaveBeenCalledTimes(1);
  });
});

const read = (...path: string[]): string => readFileSync(join(__dirname, "..", "..", ...path), "utf8");

describe("generateStream: the search result cap switch", () => {
  const bigHistory: UIMessage[] = [
    history[0]!,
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
              chunks: Array.from({ length: 300 }, (_, i) => ({
                chunk_id: `c${i}`,
                chunk_index: i,
                item_name: "FST-2 handbook",
                rerank_score: 1 - i * 0.001,
                chunk_content: hitText(i),
              })),
            }),
          },
        },
        { type: "text", text: "It is 24 months." },
      ],
    },
  ];
  const capWith = (tokens: number): ResolvedOptimization => ({
    enabled: true,
    measures: { ...DEFAULT_MEASURES, dedupe_search_hits: false, search_result_cap_enabled: true, search_result_cap_tokens: tokens },
    source: "instance",
  });

  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("records nothing for the cap when the switch is on and the cap is not", async () => {
    const { model, result } = await runSearchTurn(ENABLED, bigHistory, "And for wear parts?", { searches: 0 });
    expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).not.toContain("omitted_hits");
    expect(result.ledger.snapshot(true).saved.search_result_cap ?? 0).toBe(0);
  });

  it("a cap change between turns changes the history prefix once, then it is stable", async () => {
    const strip = (p: unknown[]) => p.map(withoutProviderOptions);
    const a = await runSearchTurn(capWith(20000), bigHistory, "Turn A?", { searches: 0, firstCall: 2 });
    const promptA = strip(a.model.doStreamCalls[0]!.prompt as unknown[]);
    expect(promptA.join("")).toContain("omitted_hits");

    const storedA = [...a.result.originalMessages, a.responseMessage];
    const b = await runSearchTurn(capWith(8000), storedA, "Turn B?", { searches: 0, firstCall: 3 });
    const promptB = strip(b.model.doStreamCalls[0]!.prompt as unknown[]);
    const storedB = [...b.result.originalMessages, b.responseMessage];
    const c = await runSearchTurn(capWith(8000), storedB, "Turn C?", { searches: 0, firstCall: 4 });
    const promptC = strip(c.model.doStreamCalls[0]!.prompt as unknown[]);

    // The stored search result opens every prompt: system, first question, then the tool exchange
    // (the call, its result and the answer). Everything after is that turn's own messages.
    const HISTORY = 5;
    expect(promptA.slice(0, HISTORY).join("")).toContain("omitted_hits");
    // Same history, a different budget: the history prefix differs from A's once...
    expect(promptB.slice(0, HISTORY)).not.toEqual(promptA.slice(0, HISTORY));
    // ...and from then on turn C starts with exactly the history prefix turn B sent.
    expect(promptC.slice(0, HISTORY)).toEqual(promptB.slice(0, HISTORY));
  });
});

describe("chat route wiring", () => {
  const routes = read("src", "exulu", "routes.ts");

  it("resolves the optimization once per turn through the shared helper", () => {
    expect(routes).toContain("await resolveOptimizationForAgent(agent)");
    expect(routes).not.toContain("resolveOptimization({");
  });

  it("the shared helper reads licence, instance and agent setting, and falls back to off when resolving fails", () => {
    const settings = read("ee", "session-optimization", "settings.ts");
    expect(settings).toContain("licensed: true,");
    expect(settings).toContain("if (!sessionOptimizationLicensed()) return OPTIMIZATION_OFF;");
    expect(settings).toContain("instance: await getInstanceSetting(),");
    expect(settings).toContain("agent: parseAgentSetting(agent.session_optimization),");
    expect(settings.split("resolveOptimization({").length - 1).toBe(1);
    expect(settings).toContain("return OPTIMIZATION_OFF;");
  });

  it("passes the resolved optimization to generateStream and its enabled flag to the turn metadata", () => {
    expect(routes).toMatch(/modelUpstream: catalogEntry\?\.upstream_model \?\? undefined,\s+optimization,\s+\}\);/);
    expect(routes).toContain("snapshotSafely(result.ledger, optimization.enabled)");
  });

  it("the task label runs on the optimization's utility model and a moved call reaches the ledger", () => {
    const stream = read("src", "exulu", "generate-stream.ts");
    const label = stream.slice(stream.indexOf("sessionTaskLabelEnabled()) {"));
    const block = label.slice(0, label.indexOf(".catch(() => { });"));
    expect(block).toContain("modelId: utilityModelId(optimization),");
    expect(block).toContain("withUtilityFallback({ utility: candidate, fallback: model, onMoved: () => ledger.addCalls(1) })");
    expect(block).toContain("setSessionCurrentTask({");
  });

  it("the follow-up suggestions route resolves the optimization through the helper and records moved calls only above 0", () => {
    const start = routes.indexOf("let movedSuggestionCalls = 0;");
    expect(start).toBeGreaterThan(0);
    const before = routes.slice(Math.max(0, start - 300), start);
    expect(before).toContain("await resolveOptimizationForAgent(agent)");
    const after = routes.slice(start, start + 3500);
    expect(after).toContain("modelId: utilityModelId(optimization),");
    expect(after).toContain("movedSuggestionCalls > 0");
    expect(after).toContain("name: UTILITY_CALLS_STATISTIC,");
    expect(after).toContain("count: movedSuggestionCalls,");
    // The calls row failing must not fail the suggestions.
    expect(after).toMatch(/count: movedSuggestionCalls,[\s\S]*?\.catch\(/);
  });

  it("leaves the routine caller untouched", () => {
    const workers = read("ee", "workers.ts");
    const call = workers.slice(workers.indexOf("await generateStream({"));
    expect(call.slice(0, call.indexOf("});"))).not.toContain("optimization");
  });
});
