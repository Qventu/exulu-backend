import { parseMeasureValues, DEFAULT_MEASURES, CAP_RANGE, ALWAYS_ON_MEASURES } from "./measures";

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

describe("catalogue constants", () => {
    it("has the agreed defaults, range and always-on measures", () => {
        expect(DEFAULT_MEASURES).toEqual({ dedupe_search_hits: true, search_result_cap_enabled: false, search_result_cap_tokens: 20000 });
        expect(CAP_RANGE).toEqual({ min: 5000, max: 60000, step: 1000 });
        expect(ALWAYS_ON_MEASURES).toEqual(["slim_search_output"]);
    });
});
