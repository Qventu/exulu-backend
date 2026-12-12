import { formatMissingModels, formatModelTable, mapModel, missingModels, parseModelList, parseModelMap, usedModelCounts } from "./model-map";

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
