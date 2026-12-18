/**
 * Who can be shown a Connect card (finding I3): generateStream runs for the interactive chat route and
 * for worker runs (evals, routines). Only the chat route may say "a Connect button was shown"; every
 * other caller gets the plain refusal, so generateStream must take the answer from its caller.
 * The converter is stubbed: the run stops right after it with the arguments it received.
 */
const mockConvert = jest.fn();
jest.mock("@SRC/templates/tools/convert-exulu-tools-to-ai-sdk-tools", () => ({
  ...jest.requireActual("@SRC/templates/tools/convert-exulu-tools-to-ai-sdk-tools"),
  convertExuluToolsToAiSdkTools: (...args: unknown[]) => {
    mockConvert(...args);
    throw new Error("stop after convert");
  },
}));
jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn(async () => ({ db: {} })) }));
jest.mock("./memory/recall", () => ({
  ...jest.requireActual("./memory/recall"),
  recallMemories: jest.fn(async () => ({ promptBlock: "", memoryItems: [] })),
}));
jest.mock("@EE/invoke-skills/skill-actions/load", () => ({
  ...jest.requireActual("@EE/invoke-skills/skill-actions/load"),
  loadTurnRequestActions: jest.fn(async () => ({ actions: {}, unreadable: [] })),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateStream } from "./generate-stream";

const CAN_ANSWER_CARDS_ARG = 28; // position of canAnswerCards in convertExuluToolsToAiSdkTools

const run = (extra: Record<string, unknown> = {}) =>
  generateStream({
    user: { id: 7 } as any,
    agent: { id: "a1", name: "A", tools: [] } as any,
    message: { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] } as any,
    languageModel: {} as any,
    ...extra,
  });

beforeEach(() => {
  mockConvert.mockClear();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("generateStream: Connect cards only for the interactive chat", () => {
  it("a worker or eval call (no flag) tells the converter that no card can be answered", async () => {
    await expect(run({ changingActions: "refuse" })).rejects.toThrow("stop after convert");
    expect(mockConvert).toHaveBeenCalledTimes(1);
    expect(mockConvert.mock.calls[0][CAN_ANSWER_CARDS_ARG]).toBe(false);
  });

  it("the chat route's flag is passed through", async () => {
    await expect(run({ canAnswerCards: true })).rejects.toThrow("stop after convert");
    expect(mockConvert.mock.calls[0][CAN_ANSWER_CARDS_ARG]).toBe(true);
  });

  it("only the streaming chat route sets the flag; the worker does not", () => {
    const routes = readFileSync(join(__dirname, "routes.ts"), "utf8");
    expect(routes.split("canAnswerCards: true").length - 1).toBe(1);
    const workers = readFileSync(join(__dirname, "../../ee/workers.ts"), "utf8");
    expect(workers).not.toContain("canAnswerCards");
  });
});
