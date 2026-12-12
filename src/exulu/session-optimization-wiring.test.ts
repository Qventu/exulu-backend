/**
 * Session optimization wiring (Stage 2a, task 4). No measure acts yet, so the request the model
 * receives must not depend on the `optimization` argument: absent, off, or enabled with default
 * measures all give the same bytes. Tasks 5 and 6 change the enabled case deliberately.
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
    convertExuluToolsToAiSdkTools: async () => ({
      knowledge_search: tool({
        description: "Searches the knowledge base.",
        inputSchema: z.object({ query: z.string() }),
        execute: async () => ({ ok: true }),
      }),
    }),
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
          results: [
            { id: "c1", item_name: "FST-2 handbook", chunk_content: "The FST-2 carries a 24 month warranty." },
            { id: "c2", item_name: "FST-2 handbook", chunk_content: "The warranty excludes wear parts." },
          ],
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

describe("generateStream: the optimization argument changes nothing yet", () => {
  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("sends the same prompt with no argument, with OPTIMIZATION_OFF and with measures enabled", async () => {
    const absent = await promptFor();
    const off = await promptFor(OPTIMIZATION_OFF);
    const enabled = await promptFor(ENABLED);

    // The fixture really carries the search result, so the comparison covers it.
    expect(JSON.stringify(absent)).toContain("24 month warranty");
    expect(off).toEqual(absent);
    expect(enabled).toEqual(absent);
    expect(JSON.stringify(enabled)).toBe(JSON.stringify(absent));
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
