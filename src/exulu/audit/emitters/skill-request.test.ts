import { buildSkillRequestEvent } from "./skill-request";

const ctx = {
  skill: { id: "sk-1", name: "Search", version: 4 },
  action: "lookup",
  method: "POST",
  host: "api.example.com",
  path: "/v1/items?token=SECRET123",
  httpStatus: 200,
  durationMs: 42,
  userId: 7,
  agentId: "ag-1",
};

test("the event has exactly the allowed fields and no query string", () => {
  const e = buildSkillRequestEvent(ctx, { nowIso: () => "2026-12-17T10:00:00.000Z" });
  expect(e.type).toBe("skill.request.sent");
  expect(Object.keys(e).sort()).toEqual(["actor", "context", "data", "durationMs", "status", "ts", "type", "v"]);
  expect(Object.keys(e.data ?? {}).sort()).toEqual([
    "action", "host", "httpStatus", "method", "path", "reason", "skillId", "skillName", "skillVersion",
  ]);
  expect(e.status).toBe("ok");
  expect(e.data?.path).toBe("/v1/items");
  expect(e.actor.userId).toBe("7");
  expect(e.context?.agentId).toBe("ag-1");
  expect(e.durationMs).toBe(42);
  expect(JSON.stringify(e)).not.toContain("SECRET123");
  expect(JSON.stringify(e)).not.toContain("?");
});

test("a call without an answer is an error event without a status", () => {
  const e = buildSkillRequestEvent({ ...ctx, httpStatus: undefined });
  expect(e.status).toBe("error");
  expect(e.data?.httpStatus).toBeUndefined();
});

test("a refusal carries its reason, no status, and is an error event", () => {
  const e = buildSkillRequestEvent({ ...ctx, httpStatus: undefined, reason: "waiting" });
  expect(e.status).toBe("error");
  expect(e.data?.reason).toBe("waiting");
  expect(e.data?.httpStatus).toBeUndefined();
});

test("a refusal after an answer (a redirect) keeps the status and is an error event", () => {
  const e = buildSkillRequestEvent({ ...ctx, httpStatus: 302, reason: "blocked" });
  expect(e.status).toBe("error");
  expect(e.data?.httpStatus).toBe(302);
});
