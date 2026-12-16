import { MockLanguageModelV3 } from "ai/test";

const update = jest.fn().mockResolvedValue(1);
jest.mock("@SRC/postgres/client", () => ({
  postgresClient: async () => ({ db: () => ({ where: () => ({ update }) }) }),
}));

const result = (text: string) => ({
  content: [{ type: "text" as const, text }],
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  },
  warnings: [],
});

describe("task label with the utility model", () => {
  let setSessionCurrentTask: typeof import("./task-description").setSessionCurrentTask;
  let withUtilityFallback: typeof import("@EE/session-optimization/utility-model").withUtilityFallback;

  beforeAll(() => {
    process.env.NEXT_PUBLIC_AGENT_VISUALIZATION = "true";
    jest.isolateModules(() => {
      setSessionCurrentTask = require("./task-description").setSessionCurrentTask;
      withUtilityFallback = require("@EE/session-optimization/utility-model").withUtilityFallback;
    });
    jest.spyOn(console, "log").mockImplementation(() => {});
  });
  afterAll(() => {
    delete process.env.NEXT_PUBLIC_AGENT_VISUALIZATION;
    jest.restoreAllMocks();
  });
  beforeEach(() => update.mockClear());

  it("a working utility model produces the label and counts one moved call", async () => {
    const addCalls = jest.fn();
    const utility = new MockLanguageModelV3({ doGenerate: async () => result("Analyzing sales data") as never });
    const own = new MockLanguageModelV3({ doGenerate: async () => result("Own label") as never });
    const model = withUtilityFallback({ utility, fallback: own, onMoved: () => addCalls(1) });
    await expect(setSessionCurrentTask({ session: "s", userMessage: "hi", model })).resolves.toBe(true);
    expect(update).toHaveBeenCalledWith({ currenttask: "Analyzing sales data" });
    expect(addCalls).toHaveBeenCalledTimes(1);
  });

  it("a utility model that rejects at call time: the chat model labels and nothing is counted", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const addCalls = jest.fn();
    const utility = new MockLanguageModelV3({
      doGenerate: async () => {
        throw new Error("unknown model");
      },
    });
    const own = new MockLanguageModelV3({ doGenerate: async () => result("Own label") as never });
    const model = withUtilityFallback({ utility, fallback: own, onMoved: () => addCalls(1) });
    await setSessionCurrentTask({ session: "s", userMessage: "hi", model });
    expect(update).toHaveBeenCalledWith({ currenttask: "Own label" });
    expect(addCalls).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
