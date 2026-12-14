import { MockLanguageModelV3 } from "ai/test";
import { countingModel, resolveUtilityModel, utilityModelId } from "./utility-model";
import { DEFAULT_MEASURES } from "./measures";
import { OPTIMIZATION_OFF, type ResolvedOptimization } from "./resolve";

const on = (utility_model: string): ResolvedOptimization => ({
    enabled: true,
    source: "instance",
    measures: { ...DEFAULT_MEASURES, utility_model },
});

describe("utilityModelId", () => {
    it("is undefined when the optimization is off, even if a model is stored", () => {
        expect(utilityModelId({ ...OPTIMIZATION_OFF, measures: { ...DEFAULT_MEASURES, utility_model: "cheap" } })).toBeUndefined();
    });
    it("is undefined when on with an empty or blank id", () => {
        expect(utilityModelId(on(""))).toBeUndefined();
        expect(utilityModelId(on("   "))).toBeUndefined();
    });
    it("is the trimmed id when on", () => {
        expect(utilityModelId(on(" gemini-flash "))).toBe("gemini-flash");
    });
});

describe("resolveUtilityModel", () => {
    it("keeps the fallback and does not resolve without an id", async () => {
        const resolve = jest.fn();
        expect(await resolveUtilityModel({ modelId: undefined, fallback: "own", resolve })).toEqual({ model: "own", moved: false });
        expect(resolve).not.toHaveBeenCalled();
    });
    it("returns the resolved model as moved", async () => {
        const resolve = jest.fn(async (id: string) => `model:${id}`);
        expect(await resolveUtilityModel({ modelId: "cheap", fallback: "own", resolve })).toEqual({ model: "model:cheap", moved: true });
        expect(resolve).toHaveBeenCalledWith("cheap");
    });
    it("falls back with one warning that names the model but not the error payload's secrets", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        const resolve = jest.fn(async () => {
            throw new Error("denied");
        });
        expect(await resolveUtilityModel({ modelId: "cheap", fallback: "own", resolve })).toEqual({ model: "own", moved: false });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]![0])).toContain("cheap");
        warn.mockRestore();
    });
});

describe("countingModel", () => {
    const generateResult = {
        content: [{ type: "text" as const, text: "ok" }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
    };

    it("counts each generate call and passes the result through", async () => {
        const inner = new MockLanguageModelV3({ doGenerate: async () => generateResult as never });
        const onCall = jest.fn();
        const wrapped = countingModel(inner, onCall) as MockLanguageModelV3;
        const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }];
        const r1 = await wrapped.doGenerate({ prompt } as never);
        await wrapped.doGenerate({ prompt } as never);
        expect(onCall).toHaveBeenCalledTimes(2);
        expect(inner.doGenerateCalls).toHaveLength(2);
        expect(r1.content).toEqual(generateResult.content);
        expect(wrapped.modelId).toBe(inner.modelId);
    });

    it("returns a string model id unchanged", () => {
        expect(countingModel("some-id" as never, () => {})).toBe("some-id");
    });
});
