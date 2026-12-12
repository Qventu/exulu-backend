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
          execute: async () => ({ ok: true }),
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
