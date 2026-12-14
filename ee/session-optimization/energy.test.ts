import { ENERGY_COEFFICIENTS, estimateEnergyMilliWh, modelClass } from "./energy";

describe("modelClass", () => {
    test.each([
        ["claude-sonnet-5", "large"],
        ["claude-haiku-4-5", "small"],
        ["vertex-gemini-3.5-flash", "small"],
        ["gemini-3.1-flash-lite", "small"],
        ["gemini-3-pro", "large"],
        ["gpt-5-mini", "small"],
        ["claude-auto", "large"],
        ["CLAUDE-OPUS-5", "large"],
        ["", "unknown"],
        [null, "unknown"],
        [undefined, "unknown"],
        ["(none)", "unknown"],
        ["llama-3", "unknown"],
        // Known misclassification: "minimax" contains "mini", so this large model is classed small (errs low).
        ["minimax-m2", "small"],
        ["o4-mini", "small"],
    ])("%p is %p", (id, expected) => {
        expect(modelClass(id as string | null | undefined)).toBe(expected);
    });
});

describe("estimateEnergyMilliWh", () => {
    const base = { savedTokens: 1_000_000, inputTokens: 2_000_000 };

    test("fresh tokens, large class", () => {
        expect(estimateEnergyMilliWh({ ...base, modelId: "claude-sonnet-5" })).toEqual({ lowMilliWh: 10_000, highMilliWh: 150_000 });
    });
    test("half cached", () => {
        expect(estimateEnergyMilliWh({ ...base, cachedInputTokens: 1_000_000, modelId: "claude-sonnet-5" })).toEqual({
            lowMilliWh: 5_000,
            highMilliWh: 82_500,
        });
    });
    test("small class without cache figure", () => {
        expect(estimateEnergyMilliWh({ ...base, modelId: "claude-haiku-4-5" })).toEqual({ lowMilliWh: 2_000, highMilliWh: 40_000 });
    });
    test("unknown class uses the wide row", () => {
        expect(estimateEnergyMilliWh({ ...base, modelId: "llama-3" })).toEqual({ lowMilliWh: 2_000, highMilliWh: 150_000 });
    });
    test("cached above input clamps to share 1", () => {
        expect(estimateEnergyMilliWh({ ...base, cachedInputTokens: 9_000_000, modelId: "claude-sonnet-5" })).toEqual({
            lowMilliWh: 0,
            highMilliWh: 15_000,
        });
    });
    test.each([-5, NaN, Infinity])("a bad cached figure (%p) counts as fresh", (cached) => {
        expect(estimateEnergyMilliWh({ ...base, cachedInputTokens: cached, modelId: "claude-sonnet-5" })).toEqual({
            lowMilliWh: 10_000,
            highMilliWh: 150_000,
        });
    });
    test.each([0, -1, NaN, Infinity])("savedTokens %p gives undefined", (savedTokens) => {
        expect(estimateEnergyMilliWh({ savedTokens, inputTokens: 100 })).toBeUndefined();
    });
    test.each([0, NaN, -3])("inputTokens %p gives share 0", (inputTokens) => {
        expect(estimateEnergyMilliWh({ savedTokens: 1_000_000, inputTokens, cachedInputTokens: 500, modelId: "claude-sonnet-5" })).toEqual({
            lowMilliWh: 10_000,
            highMilliWh: 150_000,
        });
    });
    test("coefficient table is frozen", () => {
        expect(Object.isFrozen(ENERGY_COEFFICIENTS)).toBe(true);
    });
});
