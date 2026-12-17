import type { User } from "@EXULU_TYPES/models/user";

import {
  approverRights,
  evaluateAction,
  loadApprovedHosts,
  markAsked,
  parseApprovals,
  removeHost,
  REQUEST_HOSTS_KEY,
  ReviewChangedError,
  reviewDefinitions,
  revokeKeyGrant,
  saveReview,
  storedKeyNames,
  type SkillRequestApprovals,
} from "./approvals";
import { PROTECTED_CONFIG_KEYS } from "@SRC/exulu/protected-config-keys";

import { fingerprintRequest } from "./request";
import type { RequestDefinition } from "./schema";

const NOW = "2026-12-17T10:00:00.000Z";
const EMPTY: SkillRequestApprovals = { actions: {} };

const def = (over: Partial<RequestDefinition> = {}): RequestDefinition => ({
  method: "GET",
  url: "https://API.Example.com/v1/items",
  headers: { Authorization: "Bearer {{key:EXAMPLE_TOKEN}}" },
  query: { q: "{{input:term}}" },
  changesData: false,
  ...over,
});
const keyless = (over: Partial<RequestDefinition> = {}): RequestDefinition =>
  def({ headers: {}, ...over });

const user = (over: Record<string, unknown> = {}): User =>
  ({ id: 7, super_admin: false, role: { id: "r", name: "x", variables: "read" }, ...over }) as unknown as User;
const superAdmin = user({ super_admin: true });
const keyManager = user({ role: { id: "r", name: "x", variables: "write" } });
const nobody = user();

const HOST = "api.example.com";

describe("approverRights", () => {
  it("maps super admin and variables write, never a role name", () => {
    expect(approverRights(superAdmin)).toEqual({ hosts: true, keys: true });
    expect(approverRights(keyManager)).toEqual({ hosts: false, keys: true });
    expect(approverRights(nobody)).toEqual({ hosts: false, keys: false });
    expect(approverRights(undefined)).toEqual({ hosts: false, keys: false });
    expect(approverRights(user({ role: { name: "super_admin", variables: "read" } }))).toEqual({ hosts: false, keys: false });
  });
});

describe("parseApprovals", () => {
  it("accepts a JSON string, an object, null and garbage", () => {
    const good = reviewDefinitions(EMPTY, { a: def() }, [], superAdmin, NOW).approvals;
    expect(parseApprovals(JSON.stringify(good))).toEqual(good);
    expect(parseApprovals(good)).toEqual(good);
    for (const bad of [null, undefined, "", "{not json", "[]", 5, true, { actions: 3 }, { actions: [] }]) {
      expect(parseApprovals(bad)).toEqual({ actions: {} });
    }
  });
  it("drops malformed entries and keeps valid ones", () => {
    const stamp = { by: "7", at: NOW };
    const parsed = parseApprovals({
      actions: {
        ok: { fingerprint: "f", approved: stamp, keys: { K: stamp, BAD: { by: 1 } } },
        noFp: { approved: stamp, keys: {} },
        noStamp: { fingerprint: "f", keys: {} },
      },
      asked: stamp,
    });
    expect(parsed).toEqual({ actions: { ok: { fingerprint: "f", approved: stamp, keys: { K: stamp } } }, asked: stamp });
  });
  it("does not let a __proto__ key name pollute anything", () => {
    const stamp = { by: "7", at: NOW };
    const parsed = parseApprovals(`{"actions":{"a":{"fingerprint":"f","approved":{"by":"7","at":"x"},"keys":{"__proto__":{"by":"7","at":"x"}}}}}`);
    expect(Object.getPrototypeOf(parsed.actions.a!.keys)).toBe(Object.prototype);
    expect(Object.hasOwn(parsed.actions.a!.keys, "__proto__")).toBe(true);
    expect(({} as any).by).toBeUndefined();
    void stamp;
  });
});

describe("evaluateAction", () => {
  it("is not ready with nothing approved", () => {
    const s = evaluateAction("list", def(), EMPTY, [], ["EXAMPLE_TOKEN"]);
    expect(s).toEqual({
      action: "list",
      method: "GET",
      host: HOST,
      changesData: false,
      hostApproved: false,
      definitionApproved: false,
      keys: [{ name: "EXAMPLE_TOKEN", granted: false, stored: true }],
      ready: false,
    });
  });
});

describe("reviewDefinitions", () => {
  it("a super admin's review approves the definition, the new host and the keys; ready when the keys are stored", () => {
    const { approvals, newHosts } = reviewDefinitions(EMPTY, { list: def() }, [], superAdmin, NOW);
    expect(newHosts).toEqual([HOST]);
    expect(approvals.actions.list!.approved).toEqual({ by: "7", at: NOW });
    expect(approvals.actions.list!.keys.EXAMPLE_TOKEN).toEqual({ by: "7", at: NOW });
    expect(evaluateAction("list", def(), approvals, [HOST], ["EXAMPLE_TOKEN"]).ready).toBe(true);
    expect(evaluateAction("list", def(), approvals, [HOST], []).ready).toBe(false);
  });

  it("a person with the variables right but not super admin: definition and keys approved, host waits", () => {
    const { approvals, newHosts } = reviewDefinitions(EMPTY, { list: def() }, [], keyManager, NOW);
    expect(newHosts).toEqual([]);
    const s = evaluateAction("list", def(), approvals, [], ["EXAMPLE_TOKEN"]);
    expect(s.definitionApproved).toBe(true);
    expect(s.keys[0]!.granted).toBe(true);
    expect(s.hostApproved).toBe(false);
    expect(s.ready).toBe(false);
  });

  it("a person with neither right: definition approved, host and keys wait", () => {
    const { approvals, newHosts } = reviewDefinitions(EMPTY, { list: def() }, [], nobody, NOW);
    expect(newHosts).toEqual([]);
    const s = evaluateAction("list", def(), approvals, [], ["EXAMPLE_TOKEN"]);
    expect(s.definitionApproved).toBe(true);
    expect(s.keys[0]!.granted).toBe(false);
    expect(s.hostApproved).toBe(false);
  });

  it("a keyless action on an approved host is ready after their review", () => {
    const { approvals } = reviewDefinitions(EMPTY, { ping: keyless() }, [HOST], nobody, NOW);
    expect(evaluateAction("ping", keyless(), approvals, [HOST], []).ready).toBe(true);
  });

  it("does not list a host that is already approved, and lists each new host once", () => {
    const defs = { a: def(), b: keyless(), c: keyless({ url: "https://other.example.org/x" }) };
    expect(reviewDefinitions(EMPTY, defs, [HOST], superAdmin, NOW).newHosts).toEqual(["other.example.org"]);
    expect(reviewDefinitions(EMPTY, defs, [], superAdmin, NOW).newHosts.sort()).toEqual([HOST, "other.example.org"]);
  });

  it.each([
    ["the URL", { url: "https://api.example.com/v2/items" }],
    ["the method", { method: "PUT" as const, changesData: true }],
    ["a header", { headers: { Authorization: "Bearer {{key:EXAMPLE_TOKEN}}", "X-A": "1" } }],
    ["a query entry", { query: { q: "{{input:term}}", limit: "5" } }],
    ["changes_data", { method: "POST" as const, changesData: false }, { method: "POST" as const, changesData: true }],
    ["the body", { method: "POST" as const, body: { a: "{{input:term}}" } }, { method: "POST" as const }],
  ])("changing %s makes the action wait again and drops its key grants", (_label, change, base = {}) => {
    const first = reviewDefinitions(EMPTY, { list: def(base as Partial<RequestDefinition>) }, [HOST], superAdmin, NOW).approvals;
    const changed = def(change as Partial<RequestDefinition>);
    expect(fingerprintRequest(changed)).not.toBe(fingerprintRequest(def(base as Partial<RequestDefinition>)));
    // evaluated against the old approvals: waits
    expect(evaluateAction("list", changed, first, [HOST], ["EXAMPLE_TOKEN"])).toMatchObject({
      definitionApproved: false,
      ready: false,
      keys: [{ name: "EXAMPLE_TOKEN", granted: false, stored: true }],
    });
    // a re-review by someone without key rights approves the definition but the grants are gone
    const again = reviewDefinitions(first, { list: changed }, [HOST], nobody, NOW).approvals;
    expect(again.actions.list!.keys).toEqual({});
    expect(evaluateAction("list", changed, again, [HOST], ["EXAMPLE_TOKEN"]).ready).toBe(false);
  });

  it("an unchanged definition keeps its earlier approver and grants through a later review", () => {
    const first = reviewDefinitions(EMPTY, { list: def() }, [HOST], superAdmin, NOW).approvals;
    const later = reviewDefinitions(first, { list: def() }, [HOST], nobody, "2026-12-18T00:00:00.000Z").approvals;
    expect(later).toEqual(first);
  });

  it("a key granted for one action is not granted for another action", () => {
    const a = def();
    const b = def({ url: "https://api.example.com/v1/other" });
    const first = reviewDefinitions(EMPTY, { a }, [HOST], superAdmin, NOW).approvals;
    const second = reviewDefinitions(first, { a, b }, [HOST], nobody, NOW).approvals;
    expect(evaluateAction("b", b, second, [HOST], ["EXAMPLE_TOKEN"]).keys[0]!.granted).toBe(false);
    expect(evaluateAction("a", a, second, [HOST], ["EXAMPLE_TOKEN"]).ready).toBe(true);
  });

  it("a key granted for one skill is not granted for another skill", () => {
    const skillA = reviewDefinitions(EMPTY, { list: def() }, [HOST], superAdmin, NOW).approvals;
    const skillB = reviewDefinitions(EMPTY, { list: def() }, [HOST], nobody, NOW).approvals;
    expect(evaluateAction("list", def(), skillA, [HOST], ["EXAMPLE_TOKEN"]).ready).toBe(true);
    expect(evaluateAction("list", def(), skillB, [HOST], ["EXAMPLE_TOKEN"]).ready).toBe(false);
  });

  it("a key that is granted but no longer stored is not ready", () => {
    const { approvals } = reviewDefinitions(EMPTY, { list: def() }, [HOST], superAdmin, NOW);
    expect(evaluateAction("list", def(), approvals, [HOST], ["OTHER"]).keys).toEqual([
      { name: "EXAMPLE_TOKEN", granted: true, stored: false },
    ]);
  });

  it("removing an action from the file removes its approval, and keeps `asked`", () => {
    const asked = { by: "9", at: NOW };
    const first = { ...reviewDefinitions(EMPTY, { a: def(), b: keyless() }, [HOST], superAdmin, NOW).approvals, asked };
    const next = reviewDefinitions(first, { b: keyless() }, [HOST], superAdmin, NOW).approvals;
    expect(Object.keys(next.actions)).toEqual(["b"]);
    expect(next.asked).toEqual(asked);
  });

  it("host comparison is on the lower-cased exact host name", () => {
    const { approvals } = reviewDefinitions(EMPTY, { ping: keyless() }, [], superAdmin, NOW);
    expect(evaluateAction("ping", keyless(), approvals, ["API.example.com".toLowerCase()], []).hostApproved).toBe(true);
    expect(evaluateAction("ping", keyless(), approvals, ["example.com"], []).hostApproved).toBe(false);
    expect(evaluateAction("ping", keyless(), approvals, ["sub.api.example.com"], []).hostApproved).toBe(false);
  });
});

// ---- storage ---------------------------------------------------------------

type Tables = { skills: any[]; variables: any[]; platform_configurations: any[] };

const makeDb = (tables: Tables) => {
  const locks: { table: string }[] = [];
  const tick = () => new Promise((r) => setImmediate(r));
  // Row locks: a `forUpdate()` read waits until the transaction holding the same lock
  // ends. Transactions otherwise interleave, so a missing lock loses an update.
  const queues = new Map<string, Promise<void>>();
  const acquire = async (key: string, held: Map<string, () => void>) => {
    if (held.has(key)) return;
    const prev = queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    queues.set(key, prev.then(() => mine));
    await prev;
    held.set(key, release);
  };
  const make = (held: Map<string, () => void>) => {
    const from = (table: keyof Tables) => {
      let crit: Record<string, unknown> = {};
      let inList: [string, unknown[]] | undefined;
      let conflict: "ignore" | "merge" | undefined;
      let mergePatch: any;
      let lock = false;
      const rows = () => tables[table];
      const matches = () =>
        rows().filter(
          (r) =>
            Object.entries(crit).every(([k, v]) => r[k] === v) && (!inList || inList[1].includes(r[inList[0]])),
        );
      const lockIfAsked = async () => {
        if (lock) await acquire(`${table}:${JSON.stringify(crit)}`, held);
      };
      const b: any = {
        where(c: Record<string, unknown>) {
          crit = c;
          return b;
        },
        whereIn(col: string, list: unknown[]) {
          inList = [col, list];
          return b;
        },
        forUpdate() {
          locks.push({ table });
          lock = true;
          return b;
        },
        select: () => b,
        first: async () => {
          await lockIfAsked();
          await tick();
          const r = matches()[0];
          return r && JSON.parse(JSON.stringify(r));
        },
        then: (res: any, rej: any) => tick().then(() => JSON.parse(JSON.stringify(matches()))).then(res, rej),
        insert(row: any) {
          b._row = row;
          return b;
        },
        onConflict: () => b,
        ignore() {
          conflict = "ignore";
          return b.exec();
        },
        merge(patch: any) {
          conflict = "merge";
          mergePatch = patch;
          return b.exec();
        },
        exec: async () => {
          await tick();
          const existing = rows().find((r) => r.config_key === b._row.config_key);
          if (!existing) rows().push({ ...b._row });
          else if (conflict === "merge") Object.assign(existing, mergePatch);
        },
        update: async (patch: any) => {
          await tick();
          for (const r of matches()) Object.assign(r, patch);
        },
      };
      return b;
    };
    return from;
  };
  const db: any = {
    from: make(new Map()),
    transaction: async (cb: any) => {
      const held = new Map<string, () => void>();
      try {
        return await cb({ from: make(held) });
      } finally {
        for (const release of held.values()) release();
      }
    },
  };
  return { db, locks };
};

const seed = (over: Partial<Tables> = {}): Tables => ({
  skills: [{ id: "s1", request_approvals: null }, { id: "s2", request_approvals: null }],
  variables: [{ name: "EXAMPLE_TOKEN" }],
  platform_configurations: [],
  ...over,
});

describe("saveReview", () => {
  it("stores the approvals, merges the host under a lock and returns the states", async () => {
    const t = seed();
    const { db, locks } = makeDb(t);
    const states = await saveReview(db, { skillId: "s1", defs: { list: def() }, user: superAdmin });
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ action: "list", ready: true, hostApproved: true });
    expect(locks.some((l) => l.table === "skills")).toBe(true);
    const hosts = await loadApprovedHosts(db);
    expect(hosts).toEqual([{ host: HOST, by: "7", at: expect.any(String) }]);
    expect(t.platform_configurations[0].config_key).toBe(REQUEST_HOSTS_KEY);
    expect(typeof t.platform_configurations[0].config_value).toBe("string");
  });

  it("does not approve the host for a person without the right, and keeps existing hosts", async () => {
    const t = seed();
    const { db } = makeDb(t);
    await saveReview(db, { skillId: "s1", defs: { list: keyless() }, user: superAdmin });
    const states = await saveReview(db, {
      skillId: "s2",
      defs: { x: keyless({ url: "https://other.example.org/" }) },
      user: keyManager,
    });
    expect(states[0]).toMatchObject({ hostApproved: false, definitionApproved: true, ready: false });
    expect((await loadApprovedHosts(db)).map((h) => h.host)).toEqual([HOST]);
  });

  it("two reviews of the same skill do not lose each other's approvals (row lock)", async () => {
    const t = seed();
    const { db } = makeDb(t);
    const defs = { list: def() };
    // One person grants the keys while another, without the right, only approves the definition.
    await Promise.all([
      saveReview(db, { skillId: "s1", defs, user: keyManager }),
      saveReview(db, { skillId: "s1", defs, user: nobody }),
    ]);
    const stored = parseApprovals(t.skills[0].request_approvals);
    expect(stored.actions.list!.keys.EXAMPLE_TOKEN).toBeDefined();
  });

  it("two concurrent reviews on different skills both add their host", async () => {
    const t = seed();
    const { db } = makeDb(t);
    await Promise.all([
      saveReview(db, { skillId: "s1", defs: { a: keyless() }, user: superAdmin }),
      saveReview(db, { skillId: "s2", defs: { a: keyless({ url: "https://other.example.org/" }) }, user: superAdmin }),
    ]);
    expect((await loadApprovedHosts(db)).map((h) => h.host).sort()).toEqual([HOST, "other.example.org"]);
  });

  it("throws for an unknown skill", async () => {
    const { db } = makeDb(seed());
    await expect(saveReview(db, { skillId: "nope", defs: {}, user: superAdmin })).rejects.toThrow();
  });
});

describe("who asked", () => {
  const ASKED = { by: "3", at: "2026-12-01T00:00:00.000Z" };
  const withAsked = () => seed({ skills: [{ id: "s1", request_approvals: JSON.stringify({ actions: {}, asked: ASKED }) }] });

  it("a review that leaves something waiting stamps the reviewer when asked to", async () => {
    const t = seed();
    const { db } = makeDb(t);
    await saveReview(db, { skillId: "s1", defs: { list: def() }, user: nobody, stampAsked: true });
    expect(parseApprovals(t.skills[0].request_approvals).asked).toEqual({ by: "7", at: expect.any(String) });
  });

  it("without stampAsked a review that leaves something waiting keeps the earlier stamp", async () => {
    const t = withAsked();
    const { db } = makeDb(t);
    await saveReview(db, { skillId: "s1", defs: { list: def() }, user: nobody });
    expect(parseApprovals(t.skills[0].request_approvals).asked).toEqual(ASKED);
  });

  it("the stamp is kept until everything is ready, then removed", async () => {
    const t = withAsked();
    const { db } = makeDb(t);
    const states = await saveReview(db, { skillId: "s1", defs: { list: def() }, user: superAdmin, stampAsked: true });
    expect(states.every((s) => s.ready)).toBe(true);
    expect(parseApprovals(t.skills[0].request_approvals).asked).toBeUndefined();
  });

  it("markAsked stamps the person on the skill and keeps its approvals", async () => {
    const t = seed();
    const { db, locks } = makeDb(t);
    await saveReview(db, { skillId: "s1", defs: { list: def() }, user: nobody });
    const before = parseApprovals(t.skills[0].request_approvals).actions;
    await markAsked(db, { skillId: "s1", user: keyManager });
    const after = parseApprovals(t.skills[0].request_approvals);
    expect(after.actions).toEqual(before);
    expect(after.asked).toEqual({ by: "7", at: expect.any(String) });
    expect(locks.filter((l) => l.table === "skills").length).toBeGreaterThanOrEqual(2);
  });
});

describe("removeHost", () => {
  it("by a super admin makes every action on it wait; anyone else is refused", async () => {
    const t = seed();
    const { db } = makeDb(t);
    await saveReview(db, { skillId: "s1", defs: { list: def() }, user: superAdmin });
    expect(await removeHost(db, HOST, keyManager)).toBe(false);
    expect(await removeHost(db, HOST, nobody)).toBe(false);
    expect((await loadApprovedHosts(db)).map((h) => h.host)).toEqual([HOST]);
    expect(await removeHost(db, "API.example.com", superAdmin)).toBe(true);
    expect(await loadApprovedHosts(db)).toEqual([]);
    const states = await saveReview(db, { skillId: "s1", defs: { list: def() }, user: nobody });
    expect(states[0]).toMatchObject({ hostApproved: false, ready: false });
    expect(await removeHost(db, "unknown.example", superAdmin)).toBe(false);
  });
});

describe("revokeKeyGrant", () => {
  it("only with the variables right; the action then waits", async () => {
    const t = seed();
    const { db } = makeDb(t);
    await saveReview(db, { skillId: "s1", defs: { list: def() }, user: superAdmin });
    const input = { skillId: "s1", action: "list", key: "EXAMPLE_TOKEN" };
    expect(await revokeKeyGrant(db, { ...input, user: nobody })).toBe(false);
    expect(parseApprovals(t.skills[0].request_approvals).actions.list!.keys.EXAMPLE_TOKEN).toBeDefined();
    expect(await revokeKeyGrant(db, { ...input, user: keyManager })).toBe(true);
    expect(await revokeKeyGrant(db, { ...input, user: keyManager })).toBe(false);
    const states = await saveReview(db, { skillId: "s1", defs: { list: def() }, user: nobody });
    expect(states[0]!.keys[0]!.granted).toBe(false);
  });
});

describe("storedKeyNames", () => {
  it("returns the asked names that exist as variables", async () => {
    const { db } = makeDb(seed({ variables: [{ name: "A" }, { name: "B" }] }));
    expect((await storedKeyNames(db, ["A", "C"])).sort()).toEqual(["A"]);
    expect(await storedKeyNames(db, [])).toEqual([]);
  });
});

describe("saveReview with expected fingerprints", () => {
  const expectedOf = (defs: Record<string, RequestDefinition>) =>
    Object.fromEntries(Object.entries(defs).map(([n, d]) => [n, fingerprintRequest(d)]));
  const MESSAGE = "This skill changed while you were looking at it. Review it again.";

  it("approves when the definitions are the ones shown", async () => {
    const t = seed();
    const { db } = makeDb(t);
    const defs = { list: def(), ping: keyless() };
    const states = await saveReview(db, { skillId: "s1", defs, user: superAdmin, expected: expectedOf(defs) });
    expect(states.every((s) => s.ready)).toBe(true);
  });

  it.each([
    ["a definition changed", (d: any) => ({ ...d, list: def({ url: "https://api.example.com/other" }) })],
    ["an action was added", (d: any) => ({ ...d, extra: keyless() })],
    ["an action was removed", (d: any) => ({ list: d.list })],
  ])("refuses and writes nothing when %s after the reviewer looked", async (_label, change) => {
    const t = seed();
    const { db } = makeDb(t);
    const shown = { list: def(), ping: keyless() };
    const expected = expectedOf(shown);
    const err = await saveReview(db, { skillId: "s1", defs: change(shown), user: superAdmin, expected }).catch((e) => e);
    expect(err).toBeInstanceOf(ReviewChangedError);
    expect(err.message).toBe(MESSAGE);
    expect(t.skills[0].request_approvals).toBeNull();
    expect(t.platform_configurations).toEqual([]);
  });

  it("is optional: without it the review applies as before", async () => {
    const { db } = makeDb(seed());
    await expect(saveReview(db, { skillId: "s1", defs: { list: def() }, user: superAdmin })).resolves.toHaveLength(1);
  });
});

describe("protected config keys", () => {
  it("includes the approved hosts row", () => {
    expect(PROTECTED_CONFIG_KEYS).toContain(REQUEST_HOSTS_KEY);
  });
  it("creates the hosts row private", async () => {
    const t = seed();
    const { db } = makeDb(t);
    await saveReview(db, { skillId: "s1", defs: { list: def() }, user: superAdmin });
    expect(t.platform_configurations[0].rights_mode).toBe("private");
  });
});

describe("ownership of the hosts row", () => {
  it("every write sets it private with no creator, even if someone else created it earlier", async () => {
    const t = seed({
      platform_configurations: [
        { config_key: REQUEST_HOSTS_KEY, config_value: JSON.stringify({ hosts: [] }), rights_mode: "public", created_by: 5 },
      ],
    });
    const { db } = makeDb(t);
    await saveReview(db, { skillId: "s1", defs: { list: def() }, user: superAdmin });
    expect(t.platform_configurations[0]).toMatchObject({ rights_mode: "private", created_by: null });
    Object.assign(t.platform_configurations[0], { rights_mode: "public", created_by: 5 });
    expect(await removeHost(db, HOST, superAdmin)).toBe(true);
    expect(t.platform_configurations[0]).toMatchObject({ rights_mode: "private", created_by: null });
  });
});
