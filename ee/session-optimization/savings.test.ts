import { readSavings } from "./savings";

type Call = { method: string; args: unknown[] };
type Builder = { table: string; calls: Call[] };

const builders: Builder[] = [];
let savedRows: { label: string; total: string | number }[] = [];
let inputRow: { total: string | number | null } | undefined;
let callsRow: { total: string | number | null } | undefined;
let energyRows: { name: string; total: string | number | null }[] = [];
let licensed = true;
let failWith: Error | undefined;

function makeBuilder(table: string) {
    const b: Builder = { table, calls: [] };
    builders.push(b);
    const proxy: any = new Proxy(
        {},
        {
            get(_, prop: string) {
                if (prop === "then") {
                    return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
                        if (failWith) return reject(failWith);
                        const first = b.calls.some((c) => c.method === "first");
                        let value: unknown;
                        if (first) value = b.calls.some((c) => c.method === "where" && JSON.stringify(c.args) === '[{"name":"optimization_utility_calls"}]') ? callsRow : inputRow;
                        else if (b.calls.some((c) => c.method === "whereIn")) value = energyRows;
                        else value = savedRows;
                        resolve(value);
                    };
                }
                return (...args: unknown[]) => {
                    b.calls.push({ method: prop, args });
                    return proxy;
                };
            },
        },
    );
    return proxy;
}

jest.mock("@SRC/postgres/client", () => ({
    postgresClient: async () => ({ db: (table: string) => makeBuilder(table) }),
}));

jest.mock("./licence", () => ({ sessionOptimizationLicensed: () => licensed }));

const NOW = new Date("2026-12-13T10:00:00.000Z");

beforeEach(() => {
    builders.length = 0;
    savedRows = [];
    inputRow = { total: null };
    callsRow = { total: null };
    failWith = undefined;
    energyRows = [];
    licensed = true;
    jest.useFakeTimers({ now: NOW, doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval", "queueMicrotask"] });
});
afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
});

const tokens = (r: Awaited<ReturnType<typeof readSavings>>) =>
    Object.fromEntries(r.measures.map((m) => [m.measure, m.tokens]));
const callsOf = (table: string) => builders.filter((b) => b.table === table).flatMap((b) => b.calls);

describe("readSavings", () => {
    it("returns every known measure with zeros and share 0 on an empty table", async () => {
        const r = await readSavings({ days: 30 });
        expect(r).toEqual({
            days: 30,
            inputTokens: 0,
            savedTokens: 0,
            savedShare: 0,
            utilityCalls: 0,
            energyLowWh: 0,
            energyHighWh: 0,
            energyTableVersion: 1,
            measures: [
                { measure: "search_result_cap", tokens: 0, alwaysOn: false },
                { measure: "dedupe_search_hits", tokens: 0, alwaysOn: false },
                { measure: "old_tool_outputs", tokens: 0, alwaysOn: false },
                { measure: "slim_search_output", tokens: 0, alwaysOn: true },
            ],
        });
    });

    it("sums energy rows without a label or version filter when no agent is given, converts string sums and mWh to Wh", async () => {
        energyRows = [
            { name: "optimization_energy_mwh_low", total: "1500" },
            { name: "optimization_energy_mwh_low", total: 500 },
            { name: "optimization_energy_mwh_high", total: "30000000000" },
        ];
        const r = await readSavings({ days: 30 });
        expect(r.energyLowWh).toBe(2);
        expect(r.energyHighWh).toBe(30_000_000);
        expect(r.energyTableVersion).toBe(1);
        const calls = callsOf("tracking");
        expect(calls).toContainEqual({ method: "whereIn", args: ["name", ["optimization_energy_mwh_low", "optimization_energy_mwh_high"]] });
        expect(calls).not.toContainEqual({ method: "whereRaw", args: ["starts_with(label, ?)", expect.anything()] });
    });

    it("restricts energy rows to the agent label prefix", async () => {
        await readSavings({ days: 30, agentId: "ag" });
        const raw = callsOf("tracking").filter((c) => c.method === "whereRaw");
        expect(raw).toHaveLength(2);
        expect(raw.every((c) => JSON.stringify(c.args) === '["starts_with(label, ?)",["ag:"]]')).toBe(true);
    });

    it("returns zero energy and does not query it when unlicensed", async () => {
        licensed = false;
        energyRows = [{ name: "optimization_energy_mwh_high", total: 5000 }];
        const r = await readSavings({ days: 30 });
        expect(r.energyLowWh).toBe(0);
        expect(r.energyHighWh).toBe(0);
        expect(callsOf("tracking").some((c) => c.method === "whereIn")).toBe(false);
    });

    it("ignores negative energy totals", async () => {
        energyRows = [{ name: "optimization_energy_mwh_high", total: -4000 }];
        expect((await readSavings({ days: 30 })).energyHighWh).toBe(0);
    });

    it("sums per measure across agents and days, and computes the share", async () => {
        savedRows = [
            { label: "agent-a:search_result_cap", total: "300" },
            { label: "agent-b:search_result_cap", total: 100 },
            { label: "agent-a:slim_search_output", total: "50" },
        ];
        inputRow = { total: "450" };
        const r = await readSavings({ days: 7 });
        expect(tokens(r)).toEqual({ search_result_cap: 400, dedupe_search_hits: 0, old_tool_outputs: 0, slim_search_output: 50 });
        expect(r.savedTokens).toBe(450);
        expect(r.inputTokens).toBe(450);
        expect(r.savedShare).toBeCloseTo(0.5);
    });

    it("returns utility calls separately, outside savedTokens and savedShare", async () => {
        savedRows = [{ label: "a:search_result_cap", total: 100 }];
        inputRow = { total: 100 };
        callsRow = { total: "7" };
        const r = await readSavings({ days: 30 });
        expect(r.utilityCalls).toBe(7);
        expect(r.savedTokens).toBe(100);
        expect(r.savedShare).toBeCloseTo(0.5);
        expect(callsOf("tracking")).toContainEqual({ method: "where", args: [{ name: "optimization_utility_calls" }] });
    });

    it("restricts utility calls to the agent label", async () => {
        callsRow = { total: 2 };
        const r = await readSavings({ days: 30, agentId: "ag" });
        expect(r.utilityCalls).toBe(2);
        expect(callsOf("tracking").filter((c) => c.method === "where" && JSON.stringify(c.args) === '[{"label":"ag"}]')).toHaveLength(2);
    });

    it("splits the label at the last colon", async () => {
        savedRows = [{ label: "team:alpha:dedupe_search_hits", total: 10 }];
        const r = await readSavings({ days: 30 });
        expect(tokens(r).dedupe_search_hits).toBe(10);
        expect(r.measures.map((m) => m.measure)).not.toContain("team");
    });

    it("returns unknown measure ids as they are, sorted, after the known ones, not always-on", async () => {
        savedRows = [
            { label: "a:zeta_measure", total: 5 },
            { label: "a:alpha_measure", total: 7 },
        ];
        const r = await readSavings({ days: 30 });
        expect(r.measures.map((m) => m.measure)).toEqual([
            "search_result_cap",
            "dedupe_search_hits",
            "old_tool_outputs",
            "slim_search_output",
            "alpha_measure",
            "zeta_measure",
        ]);
        expect(r.measures.slice(4)).toEqual([
            { measure: "alpha_measure", tokens: 7, alwaysOn: false },
            { measure: "zeta_measure", tokens: 5, alwaysOn: false },
        ]);
        expect(r.savedTokens).toBe(12);
    });

    it("restricts saved rows to the agent id prefix and input tokens to its label, without touching agents", async () => {
        savedRows = [{ label: "agent:1:search_result_cap", total: 20 }];
        inputRow = { total: 80 };
        const r = await readSavings({ days: 30, agentId: "agent:1" });
        expect(callsOf("tracking")).toContainEqual({ method: "whereRaw", args: ["starts_with(label, ?)", ["agent:1:"]] });
        expect(callsOf("tracking")).toContainEqual({ method: "where", args: [{ label: "agent:1" }] });
        expect(callsOf("tracking")).toContainEqual({ method: "where", args: [{ name: "optimization_input_tokens" }] });
        expect(builders.some((b) => b.table === "agents")).toBe(false);
        expect(r.inputTokens).toBe(80);
        expect(r.savedShare).toBeCloseTo(0.2);
    });

    it("reads all labels of the input counter without an agent id", async () => {
        inputRow = { total: "10" };
        await readSavings({ days: 30 });
        expect(callsOf("tracking")).not.toContainEqual({ method: "where", args: [{ label: expect.anything() }] });
    });

    it("has share 0 and no input tokens when the denominator total is null", async () => {
        savedRows = [{ label: "a:search_result_cap", total: 0 }];
        inputRow = { total: null };
        const r = await readSavings({ days: 30, agentId: "a" });
        expect(r.savedShare).toBe(0);
        expect(r.inputTokens).toBe(0);
    });

    it("clamps the share to 1 when there are savings but a zero denominator", async () => {
        savedRows = [{ label: "a:search_result_cap", total: 100 }];
        inputRow = { total: 0 };
        const r = await readSavings({ days: 30, agentId: "a" });
        expect(r.savedShare).toBe(1);
    });

    it("counts negative totals as 0 and keeps the share within [0, 1]", async () => {
        savedRows = [{ label: "a:search_result_cap", total: -50 }];
        inputRow = { total: -10 };
        const r = await readSavings({ days: 30 });
        expect(r.savedTokens).toBe(0);
        expect(r.inputTokens).toBe(0);
        expect(r.savedShare).toBe(0);
        savedRows = [{ label: "a:search_result_cap", total: 100 }];
        inputRow = { total: 0 };
        expect((await readSavings({ days: 30 })).savedShare).toBe(1);
    });

    it("includes today: the period starts days-1 days back", async () => {
        await readSavings({ days: 1 });
        expect(callsOf("tracking")).toContainEqual({ method: "where", args: ["createdAt", ">=", "2026-12-13"] });
        builders.length = 0;
        await readSavings({ days: 7 });
        expect(callsOf("tracking")).toContainEqual({ method: "where", args: ["createdAt", ">=", "2026-12-07"] });
    });

    it("clamps days to 1..365, floors fractions and defaults when missing", async () => {
        expect((await readSavings({ days: 0 })).days).toBe(1);
        expect((await readSavings({ days: 9999 })).days).toBe(365);
        expect((await readSavings({ days: 7.9 })).days).toBe(7);
        expect((await readSavings({ days: undefined as unknown as number })).days).toBe(30);
        expect((await readSavings({ days: NaN })).days).toBe(30);
    });

    it("aggregates in SQL (group by label) and sets no limit", async () => {
        await readSavings({ days: 30 });
        const calls = callsOf("tracking");
        expect(calls).toContainEqual({ method: "groupBy", args: ["label"] });
        expect(calls.some((c) => c.method === "limit")).toBe(false);
    });

    it("logs and returns zeros with the known measures on a database error", async () => {
        const spy = jest.spyOn(console, "error").mockImplementation(() => {});
        failWith = new Error("connection terminated");
        const r = await readSavings({ days: 14 });
        expect(r.days).toBe(14);
        expect(r.savedTokens).toBe(0);
        expect(r.measures.map((m) => m.measure)).toEqual(["search_result_cap", "dedupe_search_hits", "old_tool_outputs", "slim_search_output"]);
        expect(spy).toHaveBeenCalled();
    });
});
