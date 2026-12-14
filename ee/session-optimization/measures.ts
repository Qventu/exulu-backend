export type MeasureId = "search_result_cap" | "dedupe_search_hits" | "old_tool_outputs";

/** Corrections that apply to every installation, licensed or not. Not switchable. */
export const ALWAYS_ON_MEASURES = ["slim_search_output"] as const;

export type MeasureValues = {
    dedupe_search_hits: boolean;
    /** Off by default: dropping hits by rank can leave out passages an answer needs. */
    search_result_cap_enabled: boolean;
    search_result_cap_tokens: number;
    old_tool_outputs_enabled: boolean;
    /** How many recent turns keep their tool outputs in full. */
    old_tool_outputs_turns: number;
    /** Model for auxiliary calls; "" means the agent's own model. */
    utility_model: string;
};

export const DEFAULT_MEASURES: Readonly<MeasureValues> = Object.freeze({
    dedupe_search_hits: true,
    search_result_cap_enabled: false,
    search_result_cap_tokens: 20000,
    // On since the late-turn replay evaluation of 2026-12-14 (see the design doc, "Stage 2b evaluation").
    old_tool_outputs_enabled: true,
    old_tool_outputs_turns: 3,
    utility_model: "",
});

export const CAP_RANGE = { min: 5000, max: 60000, step: 1000 } as const;
export const TURNS_RANGE = { min: 1, max: 10, step: 1 } as const;
const UTILITY_MODEL_MAX_LENGTH = 200;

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

    if (typeof source.old_tool_outputs_enabled === "boolean") {
        out.old_tool_outputs_enabled = source.old_tool_outputs_enabled;
    }

    const turns = source.old_tool_outputs_turns;
    if (typeof turns === "number" && Number.isFinite(turns)) {
        out.old_tool_outputs_turns = Math.min(TURNS_RANGE.max, Math.max(TURNS_RANGE.min, Math.round(turns)));
    }

    if (typeof source.utility_model === "string") {
        out.utility_model = source.utility_model.trim().slice(0, UTILITY_MODEL_MAX_LENGTH).trim();
    }

    return out;
}

/** The measures an admin can switch. The ids the ledger and the settings share. */
export const SWITCHABLE_MEASURES: readonly MeasureId[] = ["search_result_cap", "dedupe_search_hits", "old_tool_outputs"];
