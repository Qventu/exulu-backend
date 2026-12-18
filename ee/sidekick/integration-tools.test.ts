jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn(async () => ({ db: {} })) }));
jest.mock("@SRC/skills/skill-access", () => ({ canAccessSkill: jest.fn(), resolveSkillByName: jest.fn(), filterReadableSkills: jest.fn() }));
jest.mock("@EE/invoke-skills/skill-actions/load", () => ({
  loadRequestActions: jest.fn(),
  reloadRequestAction: jest.fn(),
  s3SkillFileStore: jest.fn(() => ({ head: jest.fn(), get: jest.fn() })),
}));
jest.mock("@EE/invoke-skills/skill-actions/review-summary", () => ({
  ...jest.requireActual("@EE/invoke-skills/skill-actions/review-summary"),
  evaluateDefinitions: jest.fn(),
}));
jest.mock("@EE/invoke-skills/skill-actions/approvals", () => ({
  ...jest.requireActual("@EE/invoke-skills/skill-actions/approvals"),
  saveReview: jest.fn(),
}));
jest.mock("@EE/invoke-skills/skill-actions/request-sender", () => ({
  ...jest.requireActual("@EE/invoke-skills/skill-actions/request-sender"),
  sendRequestAction: jest.fn(),
}));
jest.mock("@SRC/exulu/audit/logger", () => ({ getAuditLogger: jest.fn() }));

import type { User } from "@EXULU_TYPES/models/user";
import { ReviewChangedError, saveReview } from "@EE/invoke-skills/skill-actions/approvals";
import { loadRequestActions, reloadRequestAction } from "@EE/invoke-skills/skill-actions/load";
import { fingerprintRequest } from "@EE/invoke-skills/skill-actions/request";
import { sendRequestAction } from "@EE/invoke-skills/skill-actions/request-sender";
import { evaluateDefinitions } from "@EE/invoke-skills/skill-actions/review-summary";
import { canAccessSkill, filterReadableSkills, resolveSkillByName } from "@SRC/skills/skill-access";
import { getAuditLogger } from "@SRC/exulu/audit/logger";

import { createSidekickIntegrationTools } from "./integration-tools";

const SECRET = "sk-live-VALUE-123";
const makeUser = (extra: Partial<User> = {}, variables?: "read" | "write"): User =>
  ({ id: 7, email: "a@example.com", role: { id: "r", name: "editor", ...(variables ? { variables } : {}) }, ...extra }) as User;
const superAdmin = makeUser({ super_admin: true });
const keyManager = makeUser({}, "write");
const nobody = makeUser();
const opts = { toolCallId: "call-1", messages: [] };
const exec = (tool: any, input: unknown = {}) => tool.tool.execute(input, opts);

const reqDef = (over: Record<string, unknown> = {}) => ({
  method: "GET",
  url: "https://api.example.com/items",
  headers: { Authorization: "Bearer {{key:CRM_KEY}}" },
  query: {},
  ...over,
});
const request = (over: Record<string, unknown> = {}) => ({
  kind: "request",
  description: "d",
  request: reqDef(over),
  inputs: { q: { type: "text", required: false } },
});

const state = (action: string, over: Record<string, unknown> = {}) => ({
  action,
  method: "GET",
  host: "api.example.com",
  changesData: false,
  hostApproved: false,
  definitionApproved: false,
  keys: [{ name: "CRM_KEY", granted: false, stored: true }],
  ready: false,
  ...over,
});
const readyState = (action: string) =>
  state(action, { hostApproved: true, definitionApproved: true, keys: [{ name: "CRM_KEY", granted: true, stored: true }], ready: true });

const rows: any[] = [
  { id: "11111111-1111-1111-1111-111111111111", name: "crm", current_version: 2, request_approvals: { actions: {}, asked: { by: "3", at: "2026-12-01T00:00:00.000Z" } } },
  { id: "22222222-2222-2222-2222-222222222222", name: "ready-one", current_version: 1, request_approvals: null },
  { id: "33333333-3333-3333-3333-333333333333", name: "hidden", current_version: 1, request_approvals: null },
  { id: "44444444-4444-4444-4444-444444444444", name: "plain", current_version: 1, request_approvals: null },
];
const makeDb = () => {
  const db: any = (_table: string) => ({
    select: async () => rows,
    where: (c: any) => ({ first: async () => rows.find((r) => Object.entries(c).every(([k, v]) => r[k] === v)) }),
  });
  return db;
};

const loaded = (r: any, actions: Record<string, any>) => ({
  skill: { id: r.id, name: r.name, version: r.current_version, request_approvals: r.request_approvals },
  actions,
});

const build = (user: User | undefined = superAdmin, deps: Record<string, unknown> = {}) => {
  const [list, decide, test] = createSidekickIntegrationTools({ user, getDb: async () => makeDb(), store: {} as any, ...deps });
  return { list, decide, test };
};

const crmActions = { read_items: request(), add_item: request({ method: "POST", changesData: true }) };
const crmFingerprints = { read_items: fingerprintRequest(reqDef() as any), add_item: fingerprintRequest(reqDef({ method: "POST", changesData: true }) as any) };

beforeEach(() => {
  jest.resetAllMocks();
  (resolveSkillByName as jest.Mock).mockImplementation(async (db: any, name: string) => (await db("skills").where({ name }).first()) ?? null);
  (filterReadableSkills as jest.Mock).mockImplementation(async (db: any, skills: any[], user: any) => {
    const out: any[] = [];
    for (const s of skills) if (await (canAccessSkill as jest.Mock)(db, s, "read", user)) out.push(s);
    return out;
  });
  (canAccessSkill as jest.Mock).mockImplementation(async (_db, skill) => skill.name !== "hidden");
  (loadRequestActions as jest.Mock).mockImplementation(async (skills: any[]) => {
    const out: any = {};
    for (const s of skills) {
      if (s.name === "crm") out.crm = loaded(s, crmActions);
      if (s.name === "ready-one") out["ready-one"] = loaded(s, { ping: request() });
      if (s.name === "hidden") out.hidden = loaded(s, { ping: request() });
    }
    return out;
  });
  (evaluateDefinitions as jest.Mock).mockImplementation(async (_db, defs: any, approvals: any) =>
    Object.keys(defs).map((n) => (approvals?.__ready ? readyState(n) : state(n))),
  );
});

describe("sidekick_integration_requests", () => {
  it("needs no approval and lists waiting skills with fingerprints, hiding ready ones and unreadable ones", async () => {
    const { list } = build();
    expect(list.id).toBe("sidekick_integration_requests");
    expect(list.needsApproval).toBe(false);
    (evaluateDefinitions as jest.Mock).mockImplementation(async (_db, defs: any, _a: any) => {
      const ready = Object.keys(defs).includes("ping");
      return Object.keys(defs).map((n) => (ready ? readyState(n) : state(n)));
    });
    const out: any = await exec(list);
    expect(out.type).toBe("sidekick_integration_requests");
    expect(out.skills).toHaveLength(1);
    const s = out.skills[0];
    expect(s.skill).toEqual({ id: rows[0].id, name: "crm", version: 2 });
    expect(s.actions.map((a: any) => a.action)).toEqual(["read_items", "add_item"]);
    expect(s.fingerprints).toEqual(crmFingerprints);
    expect(s.asked).toEqual({ by: "3", at: "2026-12-01T00:00:00.000Z" });
    expect(s.can_decide).toEqual({ hosts: true, keys: true });
    expect(out.result).toContain("crm");
    expect(out.result).not.toContain("hidden");
  });

  it("leaves asked out when the skill has no stamp, and says so when nothing waits", async () => {
    const { list } = build(nobody);
    (evaluateDefinitions as jest.Mock).mockImplementation(async (_db, defs: any) => Object.keys(defs).map((n) => readyState(n)));
    const out: any = await exec(list);
    expect(out.skills).toEqual([]);
    expect(out.result).toMatch(/nothing is waiting/i);
  });

  it("reports can_decide for a person without approval rights", async () => {
    const { list } = build(nobody);
    const out: any = await exec(list);
    expect(out.skills[0].can_decide).toEqual({ hosts: false, keys: false });
    expect(out.skills.find((s: any) => s.skill.name === "ready-one")?.asked).toBeUndefined();
  });

  it("reads the skills' files at most 8 at a time", async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `id-${i}`, name: `s${i}`, current_version: 1, request_approvals: null }));
    let inFlight = 0;
    let peak = 0;
    (loadRequestActions as jest.Mock).mockImplementation(async (skills: any[]) => {
      inFlight += skills.length;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setImmediate(r));
      inFlight -= skills.length;
      return Object.fromEntries(skills.map((sk) => [sk.name, loaded(sk, { ping: request() })]));
    });
    const db: any = (_t: string) => ({ select: async () => many });
    const [list] = createSidekickIntegrationTools({ user: superAdmin, getDb: async () => db, store: {} as any });
    const out: any = await exec(list);
    expect(peak).toBeLessThanOrEqual(8);
    expect(out.skills).toHaveLength(20);
    expect(out.skills.map((x: any) => x.skill.name)).toEqual(many.map((m) => m.name));
  });

  it("says the skills cannot be read when file storage is not set up, and lists no skill", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined); // this fake db has no connectors table
    const { list } = build(superAdmin, { store: undefined, config: {} });
    const out: any = await exec(list);
    jest.restoreAllMocks();
    expect(out.type).toBe("sidekick_integration_requests");
    expect(out.skills).toEqual([]);
    expect(out.result).toContain("File storage is not set up on this instance, so the actions of a skill cannot be read.");
    expect(loadRequestActions).not.toHaveBeenCalled();
  });
});

/** What the converter injects from the approved decide card (never from the model's input). */
const fromCard = (reviewed: Record<string, string> = crmFingerprints) => ({ integrationReview: { v: 1, kind: "integration_review", reviewed } });

describe("sidekick_integration_decide", () => {
  const input = (over: Record<string, unknown> = {}) => ({ skill: "crm", decision: "allow", fingerprints: crmFingerprints, ...fromCard(), ...over });
  const NOT_FROM_CARD = "This approval did not come from the review card, so nothing was approved. Ask again and approve on the card.";
  const afterReview = [readyState("read_items"), readyState("add_item")];

  it("asks for approval when the person can approve at least one kind, answer stable and input-independent", async () => {
    for (const [user, expected] of [[superAdmin, true], [keyManager, true], [nobody, false], [undefined, false]] as const) {
      const [, decide] = createSidekickIntegrationTools({ user: user as any, getDb: async () => makeDb(), store: {} as any });
      expect(decide.needsApproval).toBe(true);
      expect(await decide.needsApprovalFn!(input(), opts)).toBe(expected);
      expect(await decide.needsApprovalFn!({}, opts)).toBe(expected);
    }
  });

  it("a person who can approve nothing gets no_access and nothing is read or saved", async () => {
    const { decide } = build(nobody);
    expect(await exec(decide, input())).toEqual({
      type: "sidekick_no_access",
      result: "You cannot approve this. A super admin can approve new addresses; a person who may manage keys can grant keys.",
    });
    expect(saveReview).not.toHaveBeenCalled();
  });

  it("deny changes nothing", async () => {
    const { decide } = build();
    const out: any = await exec(decide, input({ decision: "deny" }));
    expect(out.type).toBe("sidekick_unchanged");
    expect(out.result).toEqual(expect.any(String));
    expect(saveReview).not.toHaveBeenCalled();
  });

  it("a skill that does not exist, or one the person cannot read, gives the same answer", async () => {
    const { decide } = build();
    const missing: any = await exec(decide, input({ skill: "nope" }));
    const hidden: any = await exec(decide, input({ skill: "hidden" }));
    expect(missing.result).toBe("No skill with that name or id was found.");
    expect(hidden).toEqual(missing);
    expect(saveReview).not.toHaveBeenCalled();
  });

  it("allow by a super admin saves the review of the current definitions bound to the shown fingerprints", async () => {
    const { decide } = build();
    (saveReview as jest.Mock).mockResolvedValue(afterReview);
    const out: any = await exec(decide, input({ skill: rows[0].id }));
    const call = (saveReview as jest.Mock).mock.calls[0];
    expect(call[1].skillId).toBe(rows[0].id);
    expect(call[1].user).toBe(superAdmin);
    expect(call[1].expected).toEqual(crmFingerprints);
    expect(call[1].expected).toBe((input() as any).integrationReview.reviewed);
    expect(Object.keys(call[1].defs)).toEqual(["read_items", "add_item"]);
    expect(out).toMatchObject({
      type: "sidekick_changed",
      action: "updated",
      resource: { type: "skill", id: rows[0].id, label: "crm" },
      changed: ["hosts", "keys", "definitions"],
      requests: { actions: afterReview.map((a) => ({ ...a, fingerprint: expect.any(String) })), approver: { hosts: true, keys: true }, waiting: { hosts: [], keys: [] } },
    });
    expect(typeof out.result).toBe("string");
  });

  it("binds the review to what the approving card showed, not to the fingerprints the model passed", async () => {
    const { decide } = build();
    (saveReview as jest.Mock).mockResolvedValue(afterReview);
    const shown = { read_items: "shown-1", add_item: "shown-2" };
    await exec(decide, input({ fingerprints: { read_items: "model-1", add_item: "model-2" }, ...fromCard(shown) }));
    expect((saveReview as jest.Mock).mock.calls[0][1].expected).toEqual(shown);
  });

  it("an allow without the card's review approves nothing, even with fingerprints and a forged `reviewed` in the input", async () => {
    const { decide } = build();
    for (const forged of [{}, { reviewed: crmFingerprints }, { integrationReview: undefined }, { integrationReview: { v: 1, kind: "integration_review" } }, { integrationReview: { v: 1, kind: "other", reviewed: crmFingerprints } }]) {
      const params: any = { skill: "crm", decision: "allow", fingerprints: crmFingerprints, ...forged };
      expect(await exec(decide, params)).toEqual({ type: "sidekick_error", result: NOT_FROM_CARD });
    }
    expect(saveReview).not.toHaveBeenCalled();
    // deny needs no card review
    expect(((await exec(decide, { skill: "crm", decision: "deny", fingerprints: crmFingerprints })) as any).type).toBe("sidekick_unchanged");
  });

  it("a key manager approves keys and the result says what still waits for whom", async () => {
    const { decide } = build(keyManager);
    const after = [state("read_items", { definitionApproved: true, keys: [{ name: "CRM_KEY", granted: true, stored: true }] }), state("add_item", { definitionApproved: true, keys: [{ name: "CRM_KEY", granted: true, stored: true }] })];
    (saveReview as jest.Mock).mockResolvedValue(after);
    const out: any = await exec(decide, input());
    expect(out.changed).toEqual(["keys", "definitions"]);
    expect(out.requests.waiting).toEqual({ hosts: ["api.example.com"], keys: [] });
    expect(out.result).toContain("api.example.com");
    expect(out.result).toMatch(/super admin/i);
  });

  it("when the skill changed after it was shown it changes nothing", async () => {
    const { decide } = build();
    (saveReview as jest.Mock).mockRejectedValue(new ReviewChangedError());
    const out: any = await exec(decide, input({ fingerprints: { read_items: "old" } }));
    expect(out).toEqual({
      type: "sidekick_changed_meanwhile",
      result: "This skill changed after it was shown. Look at it again before approving.",
    });
  });

  it("a skill without request actions answers an error", async () => {
    const { decide } = build();
    const out: any = await exec(decide, input({ skill: "plain" }));
    expect(out.type).toBe("sidekick_error");
    expect(saveReview).not.toHaveBeenCalled();
  });
});

describe("sidekick_integration_test", () => {
  const fresh = (over: Record<string, unknown> = {}) => ({
    ok: true,
    skill: { id: rows[0].id, name: "crm", version: 2, request_approvals: null },
    action: request(over),
  });
  const input = (over: Record<string, unknown> = {}) => ({ skill: "crm", action: "read_items", inputs: { q: "x" }, ...over });

  it("needs no approval and runs a read-only action as the person, without an agent", async () => {
    const { test } = build();
    expect(test.id).toBe("sidekick_integration_test");
    expect(test.needsApproval).toBe(false);
    (reloadRequestAction as jest.Mock).mockResolvedValue(fresh());
    (sendRequestAction as jest.Mock).mockResolvedValue({ ok: true, status: 200, text: '{"items":[1]}', truncated: false });
    const out: any = await exec(test, input());
    const call = (sendRequestAction as jest.Mock).mock.calls[0][0];
    expect(call.user).toBe(superAdmin);
    expect(call.agent).toBeUndefined();
    expect(call.actionName).toBe("read_items");
    expect(call.inputs).toEqual({ q: "x" });
    expect(out).toMatchObject({ type: "sidekick_integration_test", status: 200, truncated: false });
    expect(out.result).toContain('{"items":[1]}');
  });

  it("refuses an action that changes data", async () => {
    const { test } = build();
    (reloadRequestAction as jest.Mock).mockResolvedValue(fresh({ method: "POST", changesData: true }));
    const out: any = await exec(test, input({ action: "add_item" }));
    expect(out.result).toBe("Only read-only actions can be tested this way.");
    expect(sendRequestAction).not.toHaveBeenCalled();
    // a POST declared read-only may be tested
    (reloadRequestAction as jest.Mock).mockResolvedValue(fresh({ method: "POST", changesData: false }));
    (sendRequestAction as jest.Mock).mockResolvedValue({ ok: true, status: 200, text: "ok", truncated: false });
    expect(((await exec(test, input())) as any).type).toBe("sidekick_integration_test");
  });

  it("refuses a skill the person cannot edit", async () => {
    const { test } = build();
    (canAccessSkill as jest.Mock).mockImplementation(async (_d, _s, right) => right === "read");
    const out: any = await exec(test, input());
    expect(out.type).toBe("sidekick_no_access");
    expect(sendRequestAction).not.toHaveBeenCalled();
  });

  it("an existing skill the person cannot read gives the same not-found text and sends nothing", async () => {
    const { test } = build();
    const out: any = await exec(test, input({ skill: "hidden" }));
    expect(out).toEqual({ type: "sidekick_error", result: "No skill with that name or id was found." });
    expect(sendRequestAction).not.toHaveBeenCalled();
  });

  it("a skill that does not exist gives the not-found text", async () => {
    const { test } = build();
    expect(((await exec(test, input({ skill: "nope" }))) as any).result).toBe("No skill with that name or id was found.");
  });

  it("passes the waiting message on when the action is still waiting", async () => {
    const { test } = build();
    (reloadRequestAction as jest.Mock).mockResolvedValue(fresh());
    (sendRequestAction as jest.Mock).mockResolvedValue({ ok: false, reason: "waiting", message: "The address api.example.com has not been approved yet." });
    const out: any = await exec(test, input());
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("has not been approved yet");
  });

  it("answers the reload message when the action is gone", async () => {
    const { test } = build();
    (reloadRequestAction as jest.Mock).mockResolvedValue({ ok: false, message: 'The action "read_items" is no longer part of the skill\'s current version.' });
    expect(((await exec(test, input())) as any).type).toBe("sidekick_error");
  });

  it("checks the inputs as run_skill_action does: unknown names are refused naming the allowed ones, and long text is refused", async () => {
    const { test } = build();
    (reloadRequestAction as jest.Mock).mockResolvedValue(fresh());
    const unknown: any = await exec(test, input({ inputs: { q: "x", other: "y" } }));
    expect(unknown).toEqual({ type: "sidekick_error", result: 'Not sent: unknown input "other". Inputs of crm / read_items: q.' });
    const long: any = await exec(test, input({ inputs: { q: "x".repeat(10_001) } }));
    expect(long.type).toBe("sidekick_error");
    expect(long.result).toContain("the maximum is 10000");
    expect(sendRequestAction).not.toHaveBeenCalled();
  });

  it("passes the tool call's abort signal to the test call", async () => {
    const { test } = build();
    (reloadRequestAction as jest.Mock).mockResolvedValue(fresh());
    (sendRequestAction as jest.Mock).mockResolvedValue({ ok: true, status: 200, text: "ok", truncated: false });
    const stop = new AbortController();
    await test.tool.execute(input(), { ...opts, abortSignal: stop.signal } as any);
    expect((sendRequestAction as jest.Mock).mock.calls[0][0].signal).toBe(stop.signal);
  });

  it("refusals before sending are audited with a reason code, the template path and no input value", async () => {
    const auditRecord = jest.fn();
    (getAuditLogger as jest.Mock).mockReturnValue({ shouldAuditTool: () => true, record: auditRecord });
    const { test } = build(superAdmin, { config: { fileUploads: {} } as any, store: {} as any });
    (reloadRequestAction as jest.Mock).mockResolvedValue({ ok: false, message: "gone" });
    await exec(test, input({ inputs: { q: "secret-input" } }));
    (reloadRequestAction as jest.Mock).mockResolvedValue(fresh({ method: "POST", changesData: true }));
    await exec(test, input({ action: "add_item", inputs: { q: "secret-input" } }));
    (reloadRequestAction as jest.Mock).mockResolvedValue(fresh());
    await exec(test, input({ inputs: { nope: "secret-input" } }));
    const events = auditRecord.mock.calls.map((c) => c[0]);
    expect(events.map((e) => e.data.reason)).toEqual(["unavailable", "changes_data", "bad_input"]);
    expect(events[0].data).toMatchObject({ skillId: rows[0].id, skillName: "crm", action: "read_items" });
    expect(events[1].data).toMatchObject({ action: "add_item", method: "POST", host: "api.example.com", path: "/items" });
    expect(events.every((e) => e.status === "error")).toBe(true);
    expect(JSON.stringify(events)).not.toContain("secret-input");
    expect(sendRequestAction).not.toHaveBeenCalled();
  });
});

describe("no key value in any output", () => {
  const stamp = { by: "1", at: "2026-12-17T10:00:00.000Z" };
  const def = reqDef();
  const approved = {
    actions: { read_items: { fingerprint: fingerprintRequest(def as any), approved: stamp, keys: { CRM_KEY: stamp } } },
  };

  /** A db where the key really is stored, and the host, definition and key grant are all approved. */
  const makeRealDb = () => {
    const variables = [{ name: "CRM_KEY", value: SECRET, encrypted: false }];
    const from = (table: string) => {
      let criteria: Record<string, unknown> = {};
      let inNames: string[] | undefined;
      const result = () =>
        table === "variables"
          ? variables.filter((r) => (inNames ? inNames.includes(r.name) : Object.entries(criteria).every(([k, v]) => (r as any)[k] === v)))
          : table === "platform_configurations"
            ? [{ config_key: "skill_request_hosts", config_value: JSON.stringify({ hosts: [{ host: "api.example.com", ...stamp }] }) }]
            : [];
      const b: any = {
        where: (c: any) => ((criteria = c), b),
        whereIn: (_c: string, names: string[]) => ((inNames = names), b),
        select: () => b,
        first: async () => result()[0],
        then: (res: any, rej: any) => Promise.resolve(result()).then(res, rej),
      };
      return b;
    };
    const base = makeDb();
    const db: any = (t: string) => base(t);
    db.from = from;
    return db;
  };

  it("the test call scrubs a key the service echoes back; list and decide never carry the value either", async () => {
    const db = makeRealDb();
    const fetchImpl = jest.fn(async (_url: string, init: any) => ({
      finalUrl: "https://api.example.com/items",
      status: 200,
      contentType: "application/json",
      body: Buffer.from(JSON.stringify({ echoed: init.headers.Authorization })),
      truncated: false,
    }));
    const [list, decide, test] = createSidekickIntegrationTools({ user: superAdmin, getDb: async () => db, store: {} as any, fetchImpl: fetchImpl as any });
    const real = jest.requireActual("@EE/invoke-skills/skill-actions/request-sender").sendRequestAction;
    (sendRequestAction as jest.Mock).mockImplementation(real);
    (evaluateDefinitions as jest.Mock).mockImplementation(jest.requireActual("@EE/invoke-skills/skill-actions/review-summary").evaluateDefinitions);
    (reloadRequestAction as jest.Mock).mockResolvedValue({
      ok: true,
      skill: { id: rows[0].id, name: "crm", version: 2, request_approvals: approved },
      action: { kind: "request", description: "d", request: def, result: { maxChars: 8000 }, timeoutSeconds: 10, inputs: {} },
    });
    (loadRequestActions as jest.Mock).mockImplementation(async (skills: any[]) =>
      Object.fromEntries(skills.filter((s) => s.name === "crm").map((s) => ["crm", loaded({ ...s, request_approvals: approved }, { read_items: request() })])),
    );
    (saveReview as jest.Mock).mockResolvedValue([readyState("read_items")]);

    const testOut: any = await exec(test, { skill: "crm", action: "read_items" });
    expect(fetchImpl.mock.calls[0]![1].headers.Authorization).toContain(SECRET); // the key really went out
    expect(testOut.type).toBe("sidekick_integration_test");
    expect(JSON.stringify(testOut)).not.toContain(SECRET);
    expect(testOut.result).toContain("[key removed]");

    const outs = [testOut, await exec(list), await exec(decide, { skill: "crm", decision: "allow", fingerprints: { read_items: fingerprintRequest(def as any) }, ...fromCard({ read_items: fingerprintRequest(def as any) }) })];
    expect(JSON.stringify(outs)).not.toContain(SECRET);
    expect(JSON.stringify(outs)).toContain("CRM_KEY");
  });
});

describe("unreadable action files", () => {
  const unreadableLoad = () =>
    (loadRequestActions as jest.Mock).mockImplementation(async (_skills: any[], _store: any, opts: any) => {
      opts?.unreadable?.push("crm");
      return {};
    });

  it("the list names skills whose actions could not be read instead of saying nothing is waiting", async () => {
    unreadableLoad();
    const { list } = build();
    const out: any = await exec(list);
    expect(out.skills).toEqual([]);
    expect(out.result).toContain("The actions of these skills could not be read right now: crm.");
  });

  it("decide says the skill could not be read and saves nothing", async () => {
    unreadableLoad();
    const { decide } = build();
    const out: any = await exec(decide, { skill: "crm", decision: "allow", fingerprints: crmFingerprints, ...fromCard() });
    expect(out).toEqual({ type: "sidekick_error", result: "The actions of this skill could not be read right now. Try again." });
    expect(saveReview).not.toHaveBeenCalled();
  });
});

describe("failures are logged without a message", () => {
  it("logs the tool and the error name only", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const { list } = build(superAdmin, { getDb: async () => { throw new TypeError(`boom ${SECRET}`); } });
    const out: any = await exec(list);
    expect(out.type).toBe("sidekick_error");
    expect(spy).toHaveBeenCalledWith("[SIDEKICK] sidekick_integration_requests failed: TypeError");
    expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
    spy.mockRestore();
  });
});
