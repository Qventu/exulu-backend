import { parseMeasureValues, DEFAULT_MEASURES, CAP_RANGE, TURNS_RANGE, ALWAYS_ON_MEASURES, SWITCHABLE_MEASURES } from "./measures";

describe("parseMeasureValues", () => {
    it("drops unknown keys and clamps the cap to the range", () => {
        expect(
            parseMeasureValues({ dedupe_search_hits: false, search_result_cap_tokens: 1234567, junk: 1 }),
        ).toEqual({ dedupe_search_hits: false, search_result_cap_tokens: 60000 });
    });

    it("clamps below the minimum", () => {
        expect(parseMeasureValues({ search_result_cap_tokens: 10 })).toEqual({ search_result_cap_tokens: 5000 });
    });

    it.each(["x", null, undefined, [], 5, true])("returns {} for %p", (raw) => {
        expect(parseMeasureValues(raw)).toEqual({});
    });

    it("rounds the cap to the step", () => {
        expect(parseMeasureValues({ search_result_cap_tokens: 7499 })).toEqual({ search_result_cap_tokens: 7000 });
        expect(parseMeasureValues({ search_result_cap_tokens: 7500 })).toEqual({ search_result_cap_tokens: 8000 });
    });

    it("accepts the cap switch as a boolean and drops other types", () => {
        expect(parseMeasureValues({ search_result_cap_enabled: true })).toEqual({ search_result_cap_enabled: true });
        expect(parseMeasureValues({ search_result_cap_enabled: "true" })).toEqual({});
    });

    it("drops values of the wrong type", () => {
        expect(parseMeasureValues({ search_result_cap_tokens: "20000", dedupe_search_hits: "true" })).toEqual({});
        expect(parseMeasureValues({ search_result_cap_tokens: NaN })).toEqual({});
        expect(parseMeasureValues({ search_result_cap_tokens: Infinity })).toEqual({});
    });
});

describe("parseMeasureValues, old tool outputs and utility model", () => {
    it("rounds the turns to an integer and clamps to TURNS_RANGE", () => {
        expect(parseMeasureValues({ old_tool_outputs_turns: 0 })).toEqual({ old_tool_outputs_turns: 1 });
        expect(parseMeasureValues({ old_tool_outputs_turns: 42 })).toEqual({ old_tool_outputs_turns: 10 });
        expect(parseMeasureValues({ old_tool_outputs_turns: 2.6 })).toEqual({ old_tool_outputs_turns: 3 });
        expect(parseMeasureValues({ old_tool_outputs_turns: 4 })).toEqual({ old_tool_outputs_turns: 4 });
    });

    it("drops non-number turns", () => {
        expect(parseMeasureValues({ old_tool_outputs_turns: "3" })).toEqual({});
        expect(parseMeasureValues({ old_tool_outputs_turns: NaN })).toEqual({});
    });

    it("accepts the switch as a boolean only", () => {
        expect(parseMeasureValues({ old_tool_outputs_enabled: false })).toEqual({ old_tool_outputs_enabled: false });
        expect(parseMeasureValues({ old_tool_outputs_enabled: "false" })).toEqual({});
    });

    it("keeps a trimmed utility model of at most 200 characters", () => {
        expect(parseMeasureValues({ utility_model: "  gemini-flash  " })).toEqual({ utility_model: "gemini-flash" });
        expect(parseMeasureValues({ utility_model: "  " })).toEqual({ utility_model: "" });
        expect(parseMeasureValues({ utility_model: "a".repeat(300) })).toEqual({ utility_model: "a".repeat(200) });
        expect(parseMeasureValues({ utility_model: 5 })).toEqual({});
        expect(parseMeasureValues({ utility_model: null })).toEqual({});
    });
});

describe("catalogue constants", () => {
    it("has the agreed defaults, range and always-on measures", () => {
        expect(DEFAULT_MEASURES).toEqual({
            dedupe_search_hits: true,
            search_result_cap_enabled: false,
            search_result_cap_tokens: 20000,
            old_tool_outputs_enabled: false,
            old_tool_outputs_turns: 3,
            utility_model: "",
        });
        expect(CAP_RANGE).toEqual({ min: 5000, max: 60000, step: 1000 });
        expect(TURNS_RANGE).toEqual({ min: 1, max: 10, step: 1 });
        expect(SWITCHABLE_MEASURES).toEqual(["search_result_cap", "dedupe_search_hits", "old_tool_outputs"]);
        expect(ALWAYS_ON_MEASURES).toEqual(["slim_search_output"]);
    });
});
