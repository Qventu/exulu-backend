import * as energy from "@EE/session-optimization/energy";
import { createTurnLedger, ledgerStep, recordLedgerStatistics, estimateToolTokens } from "./optimization-ledger";

describe("turn ledger", () => {
  test("a resident saving counts once per step it is present in", () => {
    const l = createTurnLedger();
    l.addResident("slim_search_output", 100);
    l.onStep();
    l.addResident("slim_search_output", 40);
    l.onStep();
    l.onStep();
    expect(l.snapshot(false).saved).toEqual({ slim_search_output: 380 });
    expect(l.snapshot(false).steps).toBe(3);
  });

  test("no measures: saved is an empty object, sizes are kept", () => {
    const l = createTurnLedger();
    l.setSizes({ systemTokens: 1200, toolTokens: 3400 });
    l.onStep();
    expect(l.snapshot(false)).toEqual({ enabled: false, saved: {}, systemTokens: 1200, toolTokens: 3400, steps: 1, utilityCalls: 0 });
  });

  test("zero and negative amounts are ignored", () => {
    const l = createTurnLedger();
    l.addResident("x", 0);
    l.addResident("x", -5);
    l.addResident("x", NaN);
    l.onStep();
    expect(l.snapshot(false).saved).toEqual({});
  });

  test("the same tool call id reported twice is counted once", () => {
    const l = createTurnLedger();
    l.addResident("slim_search_output", 50, "call-1");
    l.addResident("slim_search_output", 50, "call-1");
    l.addResident("slim_search_output", 10, "call-2");
    l.onStep();
    expect(l.snapshot(false).saved).toEqual({ slim_search_output: 60 });
  });

  test("ledgerStep counts a step and returns undefined", () => {
    const l = createTurnLedger();
    expect(ledgerStep(l)({ stepNumber: 0 })).toBeUndefined();
    expect(l.snapshot(false).steps).toBe(1);
  });

  test("estimateToolTokens counts name, description and schema", () => {
    const n = estimateToolTokens({ t: { description: "d".repeat(400), inputSchema: { jsonSchema: { type: "object" } } } });
    expect(n).toBeGreaterThan(100);
  });
});

describe("turn ledger: utility calls", () => {
  test("addCalls sums positive counts", () => {
    const l = createTurnLedger();
    l.addCalls(2);
    l.addCalls(1);
    expect(l.snapshot(false).utilityCalls).toBe(3);
  });

  test.each([0, -1, NaN, Infinity])("addCalls ignores %p", (n) => {
    const l = createTurnLedger();
    l.addCalls(n);
    expect(l.snapshot(false).utilityCalls).toBe(0);
  });
});

describe("recordLedgerStatistics", () => {
  const ledger = () => {
    const l = createTurnLedger();
    l.addResident("slim_search_output", 70);
    l.addResident("other", 0);
    l.onStep();
    return l;
  };

  test("writes one counter per measure with savings", async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    await recordLedgerStatistics({ ledger: ledger(), agentId: "a1", trigger: "agent", user: 3, role: "r", inputTokens: 900, update });
    expect(update).toHaveBeenCalledWith({
      name: "optimization_saved_tokens",
      label: "a1:slim_search_output",
      type: "AGENT_RUN",
      trigger: "agent",
      count: 70,
      user: 3,
      role: "r",
    });
  });

  const inputCall = (count: number) => ({
    name: "optimization_input_tokens",
    label: "a1",
    type: "AGENT_RUN",
    trigger: "agent",
    count,
    user: 3,
    role: "r",
  });

  test("also writes the input-token counter, with savings", async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    await recordLedgerStatistics({ ledger: ledger(), agentId: "a1", trigger: "agent", user: 3, role: "r", inputTokens: 1234, update });
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledWith(inputCall(1234));
  });

  test("writes the input-token counter even when nothing was saved", async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    await recordLedgerStatistics({ ledger: createTurnLedger(), agentId: "a1", trigger: "agent", user: 3, role: "r", inputTokens: 50, update });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(inputCall(50));
  });

  test.each([0, undefined, NaN, -4])("writes nothing, saved counters included, without a usable input-token count (%p)", async (value) => {
    const update = jest.fn().mockResolvedValue(undefined);
    await recordLedgerStatistics({ ledger: ledger(), agentId: "a1", trigger: "agent", inputTokens: value, update });
    expect(update).not.toHaveBeenCalled();
  });

  const callsLedger = (n: number) => {
    const l = createTurnLedger();
    l.addCalls(n);
    return l;
  };

  test("writes the utility calls row without an input-token count", async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    await recordLedgerStatistics({ ledger: callsLedger(3), agentId: "a1", trigger: "agent", user: 3, role: "r", update });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      name: "optimization_utility_calls",
      label: "a1",
      type: "AGENT_RUN",
      trigger: "agent",
      count: 3,
      user: 3,
      role: "r",
    });
  });

  test("writes the calls row next to the token counters when input tokens are known", async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    await recordLedgerStatistics({ ledger: callsLedger(2), agentId: "a1", trigger: "agent", user: 3, role: "r", inputTokens: 40, update });
    expect(update.mock.calls.map((c) => c[0].name).sort()).toEqual(["optimization_input_tokens", "optimization_utility_calls"]);
  });

  test("writes no calls row for zero moved calls", async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    await recordLedgerStatistics({ ledger: callsLedger(0), agentId: "a1", trigger: "agent", update });
    expect(update).not.toHaveBeenCalled();
  });

  test("a failing input-counter write does not throw", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const update = jest.fn().mockRejectedValue(new Error("db down"));
    await expect(recordLedgerStatistics({ ledger: createTurnLedger(), agentId: "a1", trigger: "agent", inputTokens: 9, update })).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  test("a failing statistics call is swallowed", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const update = jest.fn().mockRejectedValue(new Error("db down"));
    await expect(recordLedgerStatistics({ ledger: ledger(), agentId: "a1", trigger: "agent", inputTokens: 900, update })).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

test("a keyed zero resets an earlier amount for that key", () => {
  const l = createTurnLedger();
  l.addResident("m", 50, "k");
  l.addResident("m", 0, "k");
  l.onStep();
  expect(l.snapshot(false).saved).toEqual({});
});

describe("recordLedgerStatistics energy estimate", () => {
  const big = () => {
    const l = createTurnLedger();
    l.addResident("search_result_cap", 600_000);
    l.addResident("slim_search_output", 400_000);
    l.onStep();
    return l;
  };
  const energyRow = (name: string, count: number) => ({
    name,
    label: "a1:v1",
    type: "AGENT_RUN",
    trigger: "agent",
    count,
    user: 3,
    role: "r",
  });
  const run = (extra: Record<string, unknown>, ledger = big()) => {
    const update = jest.fn().mockResolvedValue(undefined);
    return recordLedgerStatistics({
      ledger,
      agentId: "a1",
      trigger: "agent",
      user: 3,
      role: "r",
      inputTokens: 2_000_000,
      update,
      ...extra,
    }).then(() => update);
  };
  const energyCalls = (update: jest.Mock) =>
    update.mock.calls.map((c) => c[0]).filter((c) => String(c.name).startsWith("optimization_energy"));

  afterEach(() => jest.restoreAllMocks());

  test("writes low and high rows for the total of all measures", async () => {
    const update = await run({ energyLicensed: true, modelId: "claude-sonnet-5" });
    expect(energyCalls(update)).toEqual([
      energyRow("optimization_energy_mwh_low", 10_000),
      energyRow("optimization_energy_mwh_high", 150_000),
    ]);
  });

  test("uses the cached share when given", async () => {
    const update = await run({ energyLicensed: true, modelId: "claude-sonnet-5", cachedInputTokens: 1_000_000 });
    expect(energyCalls(update)).toEqual([
      energyRow("optimization_energy_mwh_low", 5_000),
      energyRow("optimization_energy_mwh_high", 82_500),
    ]);
  });

  test("writes none without the licence flag", async () => {
    expect(energyCalls(await run({ modelId: "claude-sonnet-5" }))).toEqual([]);
    expect(energyCalls(await run({ energyLicensed: false }))).toEqual([]);
  });

  test("writes none without a usable input-token count", async () => {
    expect(energyCalls(await run({ energyLicensed: true, inputTokens: undefined }))).toEqual([]);
  });

  test("a saving whose high value rounds to 0 mWh writes the token rows and no energy rows", async () => {
    // 3 saved tokens on the large class: 3 * 150 / 1000 = 0.45 mWh, which rounds to 0.
    const tiny = createTurnLedger();
    tiny.addResident("search_result_cap", 3);
    tiny.onStep();
    const update = await run({ energyLicensed: true, modelId: "claude-sonnet-5" }, tiny);
    expect(energyCalls(update)).toEqual([]);
    const names = update.mock.calls.map((c) => c[0].name);
    expect(names).toContain("optimization_input_tokens");
    expect(names).toContain("optimization_saved_tokens");
  });

  test("writes none when nothing was saved", async () => {
    expect(energyCalls(await run({ energyLicensed: true }, createTurnLedger()))).toEqual([]);
  });

  test("a throwing estimate keeps the token rows and writes no energy rows", async () => {
    jest.spyOn(energy, "estimateEnergyMilliWh").mockImplementation(() => {
      throw new Error("boom");
    });
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const update = await run({ energyLicensed: true });
    expect(energyCalls(update)).toEqual([]);
    const names = update.mock.calls.map((c) => c[0].name);
    expect(names).toContain("optimization_input_tokens");
    expect(names).toContain("optimization_saved_tokens");
  });
});
