import {
    OPTIMIZATION_OFF,
    parseAgentSetting,
    parseInstanceSetting,
    resolveOptimization,
    type AgentSetting,
    type InstanceSetting,
} from "./resolve";
import { DEFAULT_MEASURES } from "./measures";

const on = (measures = {}): InstanceSetting => ({ enabled: true, measures });
const off = (measures = {}): InstanceSetting => ({ enabled: false, measures });

describe("resolveOptimization", () => {
    const cases: [string, { licensed: boolean; instance: InstanceSetting; agent: AgentSetting }, any][] = [
        ["unlicensed, instance on, agent own", { licensed: false, instance: on(), agent: { mode: "own", measures: { dedupe_search_hits: false } } }, OPTIMIZATION_OFF],
        ["unlicensed, instance on", { licensed: false, instance: on(), agent: null }, OPTIMIZATION_OFF],
        ["agent excluded, instance on", { licensed: true, instance: on(), agent: { mode: "excluded" } }, OPTIMIZATION_OFF],
        ["instance off, agent null", { licensed: true, instance: off(), agent: null }, OPTIMIZATION_OFF],
        [
            "instance off keeps its resolved values but enabled false",
            { licensed: true, instance: off({ search_result_cap_tokens: 30000 }), agent: null },
            { enabled: false, measures: { ...DEFAULT_MEASURES, search_result_cap_tokens: 30000 }, source: "off" },
        ],
        ["instance on, agent null, no values", { licensed: true, instance: on(), agent: null }, { enabled: true, measures: DEFAULT_MEASURES, source: "instance" }],
        [
            "instance values over defaults",
            { licensed: true, instance: on({ dedupe_search_hits: false, search_result_cap_tokens: 9000 }), agent: null },
            { enabled: true, measures: { ...DEFAULT_MEASURES, dedupe_search_hits: false, search_result_cap_tokens: 9000 }, source: "instance" },
        ],
        [
            "agent own while instance off",
            { licensed: true, instance: off(), agent: { mode: "own", measures: { search_result_cap_tokens: 12000 } } },
            { enabled: true, measures: { ...DEFAULT_MEASURES, search_result_cap_tokens: 12000 }, source: "agent" },
        ],
        [
            "agent values over instance values over defaults",
            { licensed: true, instance: on({ dedupe_search_hits: false, search_result_cap_tokens: 9000 }), agent: { mode: "own", measures: { search_result_cap_tokens: 15000 } } },
            { enabled: true, measures: { ...DEFAULT_MEASURES, dedupe_search_hits: false, search_result_cap_tokens: 15000 }, source: "agent" },
        ],
        [
            "agent sets only the cap switch and inherits the budget from the instance",
            { licensed: true, instance: on({ search_result_cap_tokens: 9000 }), agent: { mode: "own", measures: { search_result_cap_enabled: true } } },
            { enabled: true, measures: { ...DEFAULT_MEASURES, search_result_cap_enabled: true, search_result_cap_tokens: 9000 }, source: "agent" },
        ],
    ];

    it.each(cases)("%s", (_name, input, expected) => {
        expect(resolveOptimization(input)).toEqual(expected);
    });

    it("OPTIMIZATION_OFF has the agreed shape", () => {
        expect(OPTIMIZATION_OFF).toEqual({ enabled: false, measures: DEFAULT_MEASURES, source: "off" });
    });
});

describe("parseInstanceSetting", () => {
    it("accepts an object and a JSON string", () => {
        const value = { enabled: true, measures: { dedupe_search_hits: false } };
        expect(parseInstanceSetting(value)).toEqual(value);
        expect(parseInstanceSetting(JSON.stringify(value))).toEqual(value);
    });

    it("clamps measures through parseMeasureValues", () => {
        expect(parseInstanceSetting({ enabled: true, measures: { search_result_cap_tokens: 999999, junk: 1 } })).toEqual({
            enabled: true,
            measures: { search_result_cap_tokens: 60000 },
        });
    });

    it('treats enabled: "true" as false', () => {
        expect(parseInstanceSetting({ enabled: "true" }).enabled).toBe(false);
    });

    it.each([null, undefined, "{", "x", [], 5, true, "[]"])("returns the neutral value for %p", (raw) => {
        expect(parseInstanceSetting(raw)).toEqual({ enabled: false, measures: {} });
    });
});

describe("parseAgentSetting", () => {
    it("parses excluded and own, from objects and JSON strings", () => {
        expect(parseAgentSetting({ mode: "excluded" })).toEqual({ mode: "excluded" });
        expect(parseAgentSetting(JSON.stringify({ mode: "excluded" }))).toEqual({ mode: "excluded" });
        expect(parseAgentSetting({ mode: "own", measures: { dedupe_search_hits: false, junk: 1 } })).toEqual({
            mode: "own",
            measures: { dedupe_search_hits: false },
        });
        expect(parseAgentSetting(JSON.stringify({ mode: "own", measures: { search_result_cap_tokens: 1 } }))).toEqual({
            mode: "own",
            measures: { search_result_cap_tokens: 5000 },
        });
    });

    it.each([null, undefined, "{", {}, { mode: "weird" }, { mode: "own" }, { mode: "own", measures: "x" }, [], ["own"], 3])(
        "resolves malformed %p as inherit (null)",
        (raw) => {
            expect(parseAgentSetting(raw)).toBeNull();
        },
    );

    it("malformed agent values resolve as inherit through the resolver", () => {
        const instance = on({ search_result_cap_tokens: 9000 });
        for (const raw of ["{", { mode: "weird" }, { mode: "own" }, []]) {
            expect(resolveOptimization({ licensed: true, instance, agent: parseAgentSetting(raw) })).toEqual({
                enabled: true,
                measures: { ...DEFAULT_MEASURES, search_result_cap_tokens: 9000 },
                source: "instance",
            });
        }
    });
});

describe("shared defaults are immutable", () => {
    it("rejects mutation of DEFAULT_MEASURES and OPTIMIZATION_OFF, so a later resolve is unaffected", () => {
        expect(Object.isFrozen(DEFAULT_MEASURES)).toBe(true);
        expect(Object.isFrozen(OPTIMIZATION_OFF)).toBe(true);
        expect(Object.isFrozen(OPTIMIZATION_OFF.measures)).toBe(true);
        expect(() => {
            (DEFAULT_MEASURES as any).search_result_cap_tokens = 1;
        }).toThrow(TypeError);
        expect(() => {
            (OPTIMIZATION_OFF as any).enabled = true;
        }).toThrow(TypeError);
        expect(() => {
            (OPTIMIZATION_OFF.measures as any).dedupe_search_hits = false;
        }).toThrow(TypeError);

        const off = resolveOptimization({ licensed: false, instance: { enabled: true, measures: {} }, agent: null });
        expect(off.enabled).toBe(false);
        expect(off.measures.search_result_cap_tokens).toBe(20000);
        expect(off.measures.dedupe_search_hits).toBe(true);
    });
});
