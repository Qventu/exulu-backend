import { collectIntegrationReviews, collectSkillDecisions, isSkillToolPartType, parseIntegrationReview, parseSkillDecision } from "./decisions";

describe("parseSkillDecision", () => {
  test("accepts a create decision with a valid rights mode and optional rbac", () => {
    const d = parseSkillDecision(JSON.stringify({ v: 1, kind: "create", name: " Report ", description: "x", rights_mode: "users", rbac: { users: [{ id: 3, rights: "read" }] }, enableOnAgent: true }));
    expect(d).toEqual({ v: 1, kind: "create", name: "Report", description: "x", rights_mode: "users", rbac: { users: [{ id: 3, rights: "read" }] }, enableOnAgent: true });
  });
  test("rejects a create decision without a name or with an unknown rights mode", () => {
    expect(parseSkillDecision(JSON.stringify({ v: 1, kind: "create", name: "", rights_mode: "private" }))).toBeUndefined();
    expect(parseSkillDecision(JSON.stringify({ v: 1, kind: "create", name: "a", rights_mode: "friends" }))).toBeUndefined();
  });
  test("accepts an update decision with optional label and description", () => {
    expect(parseSkillDecision(JSON.stringify({ v: 1, kind: "update", label: "v2" }))).toEqual({ v: 1, kind: "update", label: "v2" });
    expect(parseSkillDecision(JSON.stringify({ v: 1, kind: "update" }))).toEqual({ v: 1, kind: "update" });
  });
  test("ignores garbage, wrong versions and unknown kinds", () => {
    expect(parseSkillDecision("not json")).toBeUndefined();
    expect(parseSkillDecision(JSON.stringify({ v: 2, kind: "create", name: "a", rights_mode: "private" }))).toBeUndefined();
    expect(parseSkillDecision(JSON.stringify({ v: 1, kind: "delete" }))).toBeUndefined();
    expect(parseSkillDecision(undefined)).toBeUndefined();
  });
});

describe("collectSkillDecisions", () => {
  test("keeps approved skill parts only, keyed by toolCallId", () => {
    const messages: any[] = [
      {
        role: "assistant",
        parts: [
          { type: "tool-skill_create", toolCallId: "c1", approval: { approved: true, reason: JSON.stringify({ v: 1, kind: "create", name: "a", description: "", rights_mode: "private" }) } },
          { type: "tool-skill_update", toolCallId: "u1", approval: { approved: false, reason: "declined" } },
          { type: "tool-memory_remember", toolCallId: "m1", approval: { approved: true, reason: JSON.stringify({ v: 1, kind: "create", name: "x", rights_mode: "private" }) } },
        ],
      },
      { role: "user", parts: [{ type: "tool-skill_create", toolCallId: "c2", approval: { approved: true, reason: "{}" } }] },
    ];
    const out = collectSkillDecisions(messages);
    expect([...out.keys()]).toEqual(["c1"]);
    expect(out.get("c1")?.kind).toBe("create");
  });
  test("isSkillToolPartType", () => {
    expect(isSkillToolPartType("tool-skill_create")).toBe(true);
    expect(isSkillToolPartType("tool-skill_list")).toBe(false);
    expect(isSkillToolPartType("skill_create")).toBe(false);
  });
});

describe("reviewed: what the card showed of the request actions", () => {
  test("a create or update decision keeps `reviewed` (string entries only); without it the decision is unchanged", () => {
    const create = { v: 1, kind: "create", name: "a", description: "", rights_mode: "private" };
    expect(parseSkillDecision(JSON.stringify({ ...create, reviewed: { lookup: "fp1", bad: 3 } }))).toEqual({ ...create, reviewed: { lookup: "fp1" } });
    expect(parseSkillDecision(JSON.stringify(create))).toEqual(create);
    expect(parseSkillDecision(JSON.stringify({ v: 1, kind: "update", reviewed: { lookup: "fp1" } }))).toEqual({ v: 1, kind: "update", reviewed: { lookup: "fp1" } });
    expect(parseSkillDecision(JSON.stringify({ v: 1, kind: "update", reviewed: ["fp1"] }))).toEqual({ v: 1, kind: "update" });
    expect(parseSkillDecision(JSON.stringify({ v: 1, kind: "update", reviewed: "fp1" }))).toEqual({ v: 1, kind: "update" });
  });
  test("an action named __proto__ stays data", () => {
    const d: any = parseSkillDecision('{"v":1,"kind":"update","reviewed":{"__proto__":"fp"}}');
    expect(Object.hasOwn(d.reviewed, "__proto__")).toBe(true);
    expect(({} as any).fp).toBeUndefined();
  });
});

describe("integration reviews (the Sidekick's decide card)", () => {
  const reason = (o: unknown) => JSON.stringify(o);
  test("parses v1 integration_review with a reviewed object; anything else is nothing", () => {
    expect(parseIntegrationReview(reason({ v: 1, kind: "integration_review", reviewed: { a: "fp" } }))).toEqual({ v: 1, kind: "integration_review", reviewed: { a: "fp" } });
    expect(parseIntegrationReview(reason({ v: 1, kind: "integration_review" }))).toBeUndefined();
    expect(parseIntegrationReview(reason({ v: 2, kind: "integration_review", reviewed: {} }))).toBeUndefined();
    expect(parseIntegrationReview(reason({ v: 1, kind: "update", reviewed: {} }))).toBeUndefined();
    expect(parseIntegrationReview("not json")).toBeUndefined();
    expect(parseIntegrationReview(undefined)).toBeUndefined();
  });
  test("collects approved decide parts only, keyed by toolCallId", () => {
    const ok = reason({ v: 1, kind: "integration_review", reviewed: { a: "fp" } });
    const messages: any[] = [
      {
        role: "assistant",
        parts: [
          { type: "tool-sidekick_integration_decide", toolCallId: "d1", approval: { approved: true, reason: ok } },
          { type: "tool-sidekick_integration_decide", toolCallId: "d2", approval: { approved: false, reason: ok } },
          { type: "tool-skill_update", toolCallId: "s1", approval: { approved: true, reason: ok } },
        ],
      },
      { role: "user", parts: [{ type: "tool-sidekick_integration_decide", toolCallId: "d3", approval: { approved: true, reason: ok } }] },
    ];
    const out = collectIntegrationReviews(messages);
    expect([...out.keys()]).toEqual(["d1"]);
    expect(out.get("d1")?.reviewed).toEqual({ a: "fp" });
    // a skill decision is never read as an integration review, nor the reverse
    expect([...collectSkillDecisions(messages).keys()]).toEqual([]);
  });
});
