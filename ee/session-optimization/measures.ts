export type MeasureId = "search_result_cap" | "dedupe_search_hits";

/** Corrections that apply to every installation, licensed or not. Not switchable. */
export const ALWAYS_ON_MEASURES = ["slim_search_output"] as const;

export type MeasureValues = {
    dedupe_search_hits: boolean;
    /** Off by default: dropping hits by rank can leave out passages an answer needs. */
    search_result_cap_enabled: boolean;
    search_result_cap_tokens: number;
};

export const DEFAULT_MEASURES: Readonly<MeasureValues> = Object.freeze({
    dedupe_search_hits: true,
    search_result_cap_enabled: false,
    search_result_cap_tokens: 20000,
});

export const CAP_RANGE = { min: 5000, max: 60000, step: 1000 } as const;

/**
 * Tolerant: unknown keys dropped, wrong types dropped, cap clamped to CAP_RANGE and
 * rounded to the step. Never throws.
 */
export function parseMeasureValues(raw: unknown): Partial<MeasureValues> {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
    const source = raw as Record<string, unknown>;
    const out: Partial<MeasureValues> = {};

    if (typeof source.dedupe_search_hits === "boolean") {
        out.dedupe_search_hits = source.dedupe_search_hits;
    }

    if (typeof source.search_result_cap_enabled === "boolean") {
        out.search_result_cap_enabled = source.search_result_cap_enabled;
    }

    const cap = source.search_result_cap_tokens;
    if (typeof cap === "number" && Number.isFinite(cap)) {
        const stepped = Math.round(cap / CAP_RANGE.step) * CAP_RANGE.step;
        out.search_result_cap_tokens = Math.min(CAP_RANGE.max, Math.max(CAP_RANGE.min, stepped));
    }

    return out;
}

/** The measures an admin can switch. The ids the ledger and the settings share. */
export const SWITCHABLE_MEASURES: readonly MeasureId[] = ["search_result_cap", "dedupe_search_hits"];
