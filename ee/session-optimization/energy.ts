/**
 * Energy estimate for the input tokens a measure kept out of a request.
 * An estimate from published ranges, never a measurement: callers show it as a range.
 */
export const ENERGY_TABLE_VERSION = 1;

export type ModelClass = "large" | "small" | "unknown";

/** Wh per million saved input tokens, table version 1. */
export const ENERGY_COEFFICIENTS: Readonly<
    Record<ModelClass, Readonly<{ freshLow: number; freshHigh: number; cachedLow: number; cachedHigh: number }>>
> = Object.freeze({
    large: Object.freeze({ freshLow: 10, freshHigh: 150, cachedLow: 0, cachedHigh: 15 }),
    small: Object.freeze({ freshLow: 2, freshHigh: 40, cachedLow: 0, cachedHigh: 4 }),
    unknown: Object.freeze({ freshLow: 2, freshHigh: 150, cachedLow: 0, cachedHigh: 15 }),
});

export const ENERGY_LOW_STATISTIC = "optimization_energy_mwh_low";
export const ENERGY_HIGH_STATISTIC = "optimization_energy_mwh_high";

const SMALL_HINTS = ["haiku", "flash", "mini", "nano", "lite"];
const LARGE_HINTS = ["opus", "sonnet", "gemini", "gpt", "claude"];

export function modelClass(modelId: string | null | undefined): ModelClass {
    const id = typeof modelId === "string" ? modelId.toLowerCase() : "";
    if (!id) return "unknown";
    // "gemini" contains "mini": without it a Pro model would be classed small.
    const withoutGemini = id.split("gemini").join("");
    if (SMALL_HINTS.some((h) => withoutGemini.includes(h))) return "small";
    if (LARGE_HINTS.some((h) => id.includes(h))) return "large";
    return "unknown";
}

const isPositive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/**
 * Low and high estimate in milli-Wh for `savedTokens` input tokens, or undefined when nothing was saved.
 * Without a usable cached-token figure every saved token counts as fresh (the cautious choice: fresh tokens carry the larger coefficients, so this raises both bounds, low and high).
 */
export function estimateEnergyMilliWh(input: {
    savedTokens: number;
    inputTokens: number;
    cachedInputTokens?: number;
    modelId?: string | null;
}): { lowMilliWh: number; highMilliWh: number } | undefined {
    if (!isPositive(input.savedTokens)) return undefined;
    const cachedOk = typeof input.cachedInputTokens === "number" && Number.isFinite(input.cachedInputTokens);
    const share =
        cachedOk && isPositive(input.inputTokens)
            ? Math.min(1, Math.max(0, (input.cachedInputTokens as number) / input.inputTokens))
            : 0;
    const cached = input.savedTokens * share;
    const fresh = input.savedTokens - cached;
    const c = ENERGY_COEFFICIENTS[modelClass(input.modelId)];
    // Wh per million tokens times tokens = micro-Wh; / 1000 = milli-Wh.
    return {
        lowMilliWh: Math.round((fresh * c.freshLow + cached * c.cachedLow) / 1000),
        highMilliWh: Math.round((fresh * c.freshHigh + cached * c.cachedHigh) / 1000),
    };
}
