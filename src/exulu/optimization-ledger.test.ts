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
    expect(l.snapshot(false)).toEqual({ enabled: false, saved: {}, systemTokens: 1200, toolTokens: 3400, steps: 1 });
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
    await recordLedgerStatistics({ ledger: ledger(), agentId: "a1", trigger: "agent", user: 3, role: "r", update });
    expect(update).toHaveBeenCalledTimes(1);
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

  test("a failing statistics call is swallowed", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const update = jest.fn().mockRejectedValue(new Error("db down"));
    await expect(recordLedgerStatistics({ ledger: ledger(), agentId: "a1", trigger: "agent", update })).resolves.toBeUndefined();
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
