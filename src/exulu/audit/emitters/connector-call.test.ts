import { buildConnectorCallEvent } from "./connector-call";

const ctx = {
  connector: { id: "c1", name: "crm" },
  tool: "search",
  changesData: true,
  outcome: "ok" as const,
  durationMs: 12,
  userId: 7,
  agentId: "ag-1",
};

test("the event has exactly the allowed fields", () => {
  const e = buildConnectorCallEvent(ctx, { nowIso: () => "2026-12-18T10:00:00.000Z" });
  expect(e.type).toBe("connector.call");
  expect(Object.keys(e).sort()).toEqual(["actor", "context", "data", "durationMs", "status", "ts", "type", "v"]);
  expect(Object.keys(e.data ?? {}).sort()).toEqual(["changesData", "connectorId", "connectorName", "outcome", "tool"]);
  expect(e.actor.userId).toBe("7");
  expect(e.status).toBe("ok");
});

test("status follows the outcome", () => {
  expect(buildConnectorCallEvent({ ...ctx, outcome: "not_connected" }).status).toBe("auth_required");
  expect(buildConnectorCallEvent({ ...ctx, outcome: "no_approver" }).status).toBe("denied");
  expect(buildConnectorCallEvent({ ...ctx, outcome: "failed" }).status).toBe("error");
});
