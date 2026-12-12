import { NO_MODEL, checkAvailability, formatMissingModels, formatModelTable, mapModel, missingModels, parseModelList, parseModelMap, usedModelCounts } from "./model-map";

describe("model map", () => {
    test("exact match wins over the catch-all; unmapped passes through without one", () => {
        const map = parseModelMap(["a=b", "*=z"]);
        expect(mapModel(map, "a")).toBe("b");
        expect(mapModel(map, "other")).toBe("z");
        expect(mapModel(parseModelMap(["a=b"]), "other")).toBe("other");
        expect(mapModel(undefined, "a")).toBe("a");
    });

    test("malformed options are refused", () => {
        for (const bad of ["nope", "=b", "a=", "", "=", "*="]) expect(() => parseModelMap([bad])).toThrow("--model-map");
        expect(() => parseModelMap(["a=b", "a=c"])).toThrow("twice");
        expect(() => parseModelMap(["*=a", "*=b"])).toThrow("more than one");
    });

    test("a target containing = keeps everything after the first =", () => {
        expect(mapModel(parseModelMap(["a=b=c"]), "a")).toBe("b=c");
    });
});

describe("availability", () => {
    test("missing models are reported after mapping, with counts", () => {
        const map = parseModelMap(["old=new"]);
        const counts = usedModelCounts(["old", "old", "keep", "gone", "gone", "gone"], map);
        const missing = missingModels(counts, new Set(["new", "keep"]));
        expect(missing).toEqual([{ model: "gone", fixtures: 3 }]);
        expect(formatMissingModels(missing)).toContain("gone: 3 fixtures");
        expect(missingModels(counts, new Set(["new", "keep", "gone"]))).toEqual([]);
    });

    test("parses the /v1/models body and rejects a body without a list", () => {
        expect(parseModelList({ data: [{ id: "a" }, { id: "b" }, {}] })).toEqual(new Set(["a", "b"]));
        expect(() => parseModelList({ error: "x" })).toThrow("no data list");
    });

    test("the no-network table marks availability as unchecked", () => {
        const text = formatModelTable(["a", "a", "b"], parseModelMap(["a=x"]));
        expect(text).toContain("a -> x: 2 fixtures, unchecked");
        expect(text).toContain("b -> b: 1 fixtures, unchecked");
    });
});

describe("table with real availability", () => {
    test("marks each row available or MISSING after mapping", () => {
        const text = formatModelTable(["a", "b"], parseModelMap(["a=x"]), new Set(["x"]));
        expect(text).toContain("a -> x: 1 fixtures, available");
        expect(text).toContain("b -> b: 1 fixtures, MISSING");
    });

    test("a missing judge model is reported and named, even when every answer model is there", () => {
        const check = checkAvailability(["a"], undefined, "judge-1", new Set(["a"]));
        expect(check).toEqual({ missing: [], judgeMissing: true });
        expect(formatMissingModels(check.missing, "judge-1")).toContain('judge model "judge-1"');
        expect(checkAvailability(["a"], undefined, "judge-1", new Set(["a", "judge-1"]))).toEqual({ missing: [], judgeMissing: false });
    });
});

describe("fixtures without a model", () => {
    test("an empty, blank or missing model is listed as (none)", () => {
        const text = formatModelTable(["", "  ", undefined, null, "a"], undefined);
        expect(text).toContain(`${NO_MODEL} -> ${NO_MODEL}: 4 fixtures, unchecked`);
        expect(NO_MODEL).toBe("(none)");
    });

    test("(none)=<model> maps them, and is reported missing when unmapped", () => {
        const map = parseModelMap(["(none)=m"]);
        expect(mapModel(map, "")).toBe("m");
        expect(mapModel(map, undefined)).toBe("m");
        expect(missingModels(usedModelCounts([""], undefined), new Set(["m"]))).toEqual([{ model: "(none)", fixtures: 1 }]);
        expect(missingModels(usedModelCounts([""], map), new Set(["m"]))).toEqual([]);
    });

    test("*=<to> still applies only when no exact entry matches, including for (none)", () => {
        expect(mapModel(parseModelMap(["*=z"]), "")).toBe("z");
        expect(mapModel(parseModelMap(["(none)=m", "*=z"]), "")).toBe("m");
        expect(mapModel(parseModelMap(["(none)=m", "*=z"]), "other")).toBe("z");
    });
});

describe("--assume-available", () => {
    test("an unlisted model passes the check when it is assumed, answer and judge alike", () => {
        const listed = new Set(["claude-auto"]);
        expect(checkAvailability(["claude-sonnet-5"], undefined, "claude-sonnet-5", listed)).toEqual({
            missing: [{ model: "claude-sonnet-5", fixtures: 1 }],
            judgeMissing: true,
        });
        expect(checkAvailability(["claude-sonnet-5"], undefined, "claude-sonnet-5", listed, new Set(["claude-sonnet-5"]))).toEqual({ missing: [], judgeMissing: false });
        // Assuming one model does not cover another.
        expect(checkAvailability(["other"], undefined, "claude-sonnet-5", listed, new Set(["claude-sonnet-5"]))).toEqual({ missing: [{ model: "other", fixtures: 1 }], judgeMissing: false });
    });

    test("the table shows 'assumed' for it, 'available' for a listed one and MISSING for the rest", () => {
        const text = formatModelTable(["a", "b", "c"], undefined, new Set(["a"]), new Set(["b"]));
        expect(text).toContain("a -> a: 1 fixtures, available");
        expect(text).toContain("b -> b: 1 fixtures, assumed");
        expect(text).toContain("c -> c: 1 fixtures, MISSING");
        expect(formatModelTable(["a"], undefined, new Set(["a"]), new Set(["a"]))).toContain("available");
    });
});
