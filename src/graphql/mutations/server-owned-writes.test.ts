/**
 * CreateOne rights_mode behavior: an explicitly provided, valid rights_mode
 * is persisted; an invalid one throws; absent still defaults to "private".
 * (Bulk-import batch access — spec 2026-07-21-bulk-import-rights-mode.)
 */

// Mock the heavy graph mutations/index.ts imports (same approach as
// validate-write-access.test.ts) — jest.mock calls are hoisted above the import.
jest.mock("@SRC/exulu/context", () => ({
  getChunksTableName: (id: string) => `${id}_chunks`,
  getTableName: (id: string) => id,
}));
jest.mock("@SRC/exulu/entities", () => ({
  resolveEntityModel: jest.fn(),
  setEntityModelSetting: jest.fn(),
}));
jest.mock("@SRC/exulu/statistics", () => ({ updateStatistic: jest.fn() }));
jest.mock("@SRC/graphql/resolvers/utils", () => ({
  contextItemsProcessorHandler: jest.fn(),
  getRequestedFields: jest.fn(() => []),
}));
jest.mock("@SRC/graphql/utilities/access-control", () => ({
  applyAccessControl: jest.fn((_t: any, q: any) => q),
}));
jest.mock("@SRC/auth/generate-key.ts", () => ({ SALT_ROUNDS: 10 }));
jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn() }));
jest.mock("@SRC/graphql/resolvers/apply-filters.ts", () => ({
  applyFilters: jest.fn(),
}));
jest.mock("@SRC/graphql/utilities/validate-super-admin-update.ts", () => ({
  validateCreateOrRemoveSuperAdminPermission: jest.fn(async () => {}),
}));
jest.mock("@SRC/graphql/utilities/encrypt-sensitive-fields.ts", () => ({
  encryptSensitiveFields: (input: any) => input,
}));
jest.mock("@SRC/graphql/utilities/sanitize-and-hydrate-fields.ts", () => ({
  finalizeRequestedFields: jest.fn((f: any) => f),
}));
jest.mock("@SRC/exulu/routines/run-state.ts", () => ({
  cancelRoutineRunRow: jest.fn(),
}));
jest.mock("@EE/queues/queues", () => ({ queues: {} }));
jest.mock("@SRC/graphql/resolvers/index.ts", () => ({
  itemsPaginationRequest: jest.fn(),
  sanitizeRequestedFields: jest.fn((f: any) => f),
}));
jest.mock("@EE/rbac-update.ts", () => ({ handleRBACUpdate: jest.fn() }));

import { createMutations } from "./index";
import { applyFilters } from "@SRC/graphql/resolvers/apply-filters.ts";

/**
 * Server-owned writes: skills.request_approvals is set by the review code only, and the
 * rows that hold instance-wide approvals (platform_configurations, protected keys) are
 * super-admin only, through every generated mutation.
 */

const skillsTable: any = {
  name: { singular: "skill", plural: "skills" },
  type: "skills",
  RBAC: true,
  fields: [
    { name: "name", type: "text" },
    { name: "request_approvals", type: "json" },
  ],
};
const configTable: any = {
  name: { singular: "platform_configuration", plural: "platform_configurations" },
  type: "platform_configurations",
  RBAC: true,
  fields: [
    { name: "config_key", type: "text" },
    { name: "config_value", type: "json" },
  ],
};

type Rows = Record<string, any[]>;
const makeDb = (rows: Rows) => {
  const captured = { inserted: [] as any[], updated: [] as any[], deleted: 0 };
  const builder = (table: string) => {
    let crit: Record<string, unknown> = {};
    const find = () =>
      (rows[table] ?? []).find((r) => Object.entries(crit).every(([k, v]) => r[k] === v));
    const q: any = {
      select: () => q,
      where: (c: any) => {
        if (c && typeof c === "object") crit = c;
        return q;
      },
      first: async () => find(),
      then: (res: any, rej: any) =>
        Promise.resolve((rows[table] ?? []).filter((r) => Object.entries(crit).every(([k, v]) => r[k] === v))).then(res, rej),
      columnInfo: async () => ({ id: {}, name: {}, config_key: {}, config_value: {}, request_approvals: {}, rights_mode: {}, created_by: {} }),
      insert: (obj: any) => {
        captured.inserted.push(obj);
        const ins: any = {
          returning: () => ins,
          onConflict: () => ({ merge: () => ins }),
          then: (res: any, rej: any) => Promise.resolve([{ ...obj }]).then(res, rej),
        };
        return ins;
      },
      update: (patch: any) => {
        captured.updated.push(patch);
        const upd: any = {
          returning: () => upd,
          then: (res: any, rej: any) => Promise.resolve([{ ...find(), ...patch }]).then(res, rej),
        };
        return upd;
      },
      del: async () => {
        captured.deleted += 1;
        return 1;
      },
    };
    return q;
  };
  const db: any = Object.assign((t: string) => builder(t), {
    from: (t: string) => builder(t),
    fn: { uuid: () => "00000000-0000-4000-8000-000000000001" },
  });
  return { db, captured };
};

const superAdmin = { id: 1, super_admin: true, role: { id: "r" } };
const ordinary = { id: 2, super_admin: false, role: { id: "r", agents: "write", users: "write", variables: "write" } };
const ctx = (db: any, user: any) => ({ db, user, req: {} });

beforeEach(() => {
  jest.clearAllMocks();
  // applyFilters is mocked: hand back the query so `first()` finds the seeded row.
  (applyFilters as jest.Mock).mockImplementation((q: any) => q);
});

describe("skills.request_approvals is server-owned", () => {
  const mutations: any = createMutations(skillsTable, [], [], [], {} as any);
  const approvals = { actions: { a: { fingerprint: "f", approved: { by: "2", at: "x" }, keys: {} } } };

  it("is absent from the generated input type", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createExuluContextsTypeDefs } = require("@SRC/graphql/schemas/index");
    const sdl: string = createExuluContextsTypeDefs(skillsTable);
    expect(sdl).toMatch(/input skillInput/);
    const input = sdl.slice(sdl.indexOf("input skillInput"));
    expect(input.slice(0, input.indexOf("}"))).not.toContain("request_approvals");
    expect(sdl.slice(0, sdl.indexOf("input skillInput"))).toContain("request_approvals");
  });

  it.each(["skillsCreateOne"])("%s drops it, upsert included", async (key) => {
    for (const upsert of [false, true]) {
      const { db, captured } = makeDb({});
      await mutations[key](null, { upsert, input: { name: "S", request_approvals: approvals } }, ctx(db, ordinary), {});
      expect(captured.inserted[0].request_approvals).toBeUndefined();
      expect(captured.inserted[0].name).toBe("S");
    }
  });

  it.each(["skillsUpdateOne", "skillsUpdateOneById"])("%s drops it", async (key) => {
    const { db, captured } = makeDb({ skills: [{ id: "s1", created_by: 1, rights_mode: "private" }] });
    await mutations[key](null, { id: "s1", where: [], input: { name: "S", request_approvals: approvals } }, ctx(db, superAdmin), {});
    expect(captured.updated.length).toBeGreaterThan(0);
    for (const patch of captured.updated) expect(patch.request_approvals).toBeUndefined();
  });

  it("skillsCopyOneById starts with no approvals", async () => {
    const { db, captured } = makeDb({
      skills: [{ id: "s1", name: "S", created_by: 1, rights_mode: "private", request_approvals: JSON.stringify(approvals) }],
    });
    await mutations.skillsCopyOneById(null, { id: "s1" }, ctx(db, superAdmin), {});
    expect(captured.inserted[0].name).toBe("S (Copy)");
    expect(captured.inserted[0].request_approvals).toBeUndefined();
  });
});

describe("users.tokens_valid_after is server-owned", () => {
  const usersTable: any = {
    name: { singular: "user", plural: "users" },
    type: "users",
    RBAC: false,
    fields: [
      { name: "email", type: "text" },
      { name: "tokens_valid_after", type: "date" },
    ],
  };
  const mutations: any = createMutations(usersTable, [], [], [], {} as any);
  const future = "2999-01-01T00:00:00.000Z";

  it("is readable but absent from the generated input type", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createExuluContextsTypeDefs } = require("@SRC/graphql/schemas/index");
    const sdl: string = createExuluContextsTypeDefs(usersTable);
    const input = sdl.slice(sdl.indexOf("input userInput"));
    expect(input.slice(0, input.indexOf("}"))).not.toContain("tokens_valid_after");
    expect(input.slice(0, input.indexOf("}"))).toContain("email");
    expect(sdl.slice(0, sdl.indexOf("input userInput"))).toContain("tokens_valid_after");
  });

  it("usersCreateOne drops it", async () => {
    const { db, captured } = makeDb({});
    await mutations.usersCreateOne(null, { upsert: false, input: { email: "a@b.c", tokens_valid_after: future } }, ctx(db, superAdmin), {});
    expect(captured.inserted[0].email).toBe("a@b.c");
    expect(captured.inserted[0].tokens_valid_after).toBeUndefined();
  });

  it.each(["usersUpdateOne", "usersUpdateOneById"])("%s drops it", async (key) => {
    const { db, captured } = makeDb({ users: [{ id: 5, email: "a@b.c" }] });
    await mutations[key](null, { id: 5, where: [], input: { email: "x@b.c", tokens_valid_after: future } }, ctx(db, superAdmin), {});
    expect(captured.updated.length).toBeGreaterThan(0);
    for (const patch of captured.updated) expect(patch.tokens_valid_after).toBeUndefined();
  });

  it("usersCopyOneById does not carry the cutoff over", async () => {
    const { db, captured } = makeDb({ users: [{ id: 5, email: "a@b.c", tokens_valid_after: future }] });
    await mutations.usersCopyOneById(null, { id: 5 }, ctx(db, superAdmin), {});
    expect(captured.inserted.length).toBeGreaterThan(0);
    expect(captured.inserted[0].tokens_valid_after).toBeUndefined();
  });
});

describe("protected platform_configurations rows are super-admin only", () => {
  const mutations: any = createMutations(configTable, [], [], [], {} as any);
  const PROTECTED = ["skill_request_hosts", "sidekick_settings"];
  const refusal = /only be changed by super admins/;
  const row = (key: string) => ({ id: "c1", config_key: key, config_value: "{}", created_by: 1, rights_mode: "public" });
  const input = (key: string) => ({ config_key: key, config_value: JSON.stringify({ hosts: [] }) });

  describe.each(PROTECTED)("%s", (key) => {
    it("refuses create and upsert by a non-super-admin, allows a super admin", async () => {
      for (const upsert of [false, true]) {
        const { db, captured } = makeDb({});
        await expect(mutations.platform_configurationsCreateOne(null, { upsert, input: input(key) }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
        expect(captured.inserted).toHaveLength(0);
        await mutations.platform_configurationsCreateOne(null, { upsert, input: input(key) }, ctx(db, superAdmin), {});
        expect(captured.inserted).toHaveLength(1);
      }
    });

    it("refuses an upsert onto the protected row by id under another key", async () => {
      const { db, captured } = makeDb({ platform_configurations: [row(key)] });
      await expect(
        mutations.platform_configurationsCreateOne(null, { upsert: true, input: { id: "c1", config_key: "harmless", config_value: "{}" } }, ctx(db, ordinary), {}),
      ).rejects.toThrow(refusal);
      expect(captured.inserted).toHaveLength(0);
    });

    it("refuses update of the row, both forms, and rename out of it", async () => {
      const { db, captured } = makeDb({ platform_configurations: [row(key)] });
      await expect(mutations.platform_configurationsUpdateOneById(null, { id: "c1", input: { config_value: "{}" } }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
      await expect(mutations.platform_configurationsUpdateOne(null, { where: [], input: { config_value: "{}" } }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
      await expect(mutations.platform_configurationsUpdateOneById(null, { id: "c1", input: { config_key: "harmless" } }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
      expect(captured.updated).toHaveLength(0);
    });

    it("refuses renaming another row into the key", async () => {
      const { db, captured } = makeDb({ platform_configurations: [row("harmless")] });
      await expect(mutations.platform_configurationsUpdateOneById(null, { id: "c1", input: { config_key: key } }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
      await expect(mutations.platform_configurationsUpdateOne(null, { where: [], input: { config_key: key } }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
      expect(captured.updated).toHaveLength(0);
    });

    it("refuses copy and remove of the row", async () => {
      const { db, captured } = makeDb({ platform_configurations: [row(key)] });
      await expect(mutations.platform_configurationsCopyOneById(null, { id: "c1" }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
      await expect(mutations.platform_configurationsRemoveOneById(null, { id: "c1" }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
      await expect(mutations.platform_configurationsRemoveOne(null, { where: [] }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
      expect(captured.inserted).toHaveLength(0);
      expect(captured.deleted).toBe(0);
    });

    it("lets a super admin update, copy and remove it", async () => {
      const { db, captured } = makeDb({ platform_configurations: [row(key)] });
      await mutations.platform_configurationsUpdateOneById(null, { id: "c1", input: { config_value: "{}" } }, ctx(db, superAdmin), {});
      await mutations.platform_configurationsRemoveOneById(null, { id: "c1" }, ctx(db, superAdmin), {});
      expect(captured.updated.length).toBeGreaterThan(0);
      expect(captured.deleted).toBeGreaterThan(0);
    });
  });

  it.each(PROTECTED)("%s: UpdateOne and RemoveOne judge every row the filter can reach", async (key) => {
    // The ordinary row comes first, so a `.first()` check would pass it by.
    const rows = () => ({ platform_configurations: [{ ...row("harmless"), id: "c0" }, row(key)] });
    for (const where of [undefined, [{ config_key: { in: ["harmless", key] } }]]) {
      const { db, captured } = makeDb(rows());
      await expect(mutations.platform_configurationsUpdateOne(null, { where, input: { description: "x" } }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
      await expect(mutations.platform_configurationsRemoveOne(null, { where }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
      expect(captured.updated).toHaveLength(0);
      expect(captured.deleted).toBe(0);
    }
  });

  it.each(PROTECTED)("with %s present, an ordinary user can still create an unrelated key", async (key) => {
    const { db, captured } = makeDb({ platform_configurations: [row(key)] });
    await mutations.platform_configurationsCreateOne(null, { input: input("other_setting") }, ctx(db, ordinary), {});
    expect(captured.inserted).toHaveLength(1);
    await expect(mutations.platform_configurationsCreateOne(null, { input: input(key) }, ctx(db, ordinary), {})).rejects.toThrow(refusal);
    await expect(
      mutations.platform_configurationsCreateOne(null, { upsert: true, input: { id: "c1", config_key: "other_setting", config_value: "{}" } }, ctx(db, ordinary), {}),
    ).rejects.toThrow(refusal);
    expect(captured.inserted).toHaveLength(1);
  });

  it("UpdateOne with no filter is fine when no row is protected", async () => {
    const { db } = makeDb({ platform_configurations: [row("harmless")] });
    const outcome = await mutations.platform_configurationsUpdateOne(null, { input: { description: "x" } }, ctx(db, ordinary), {}).then(() => "ok", (e: Error) => e.message);
    expect(outcome).not.toMatch(refusal);
  });

  it("leaves an unrelated config row to the ordinary rules", async () => {
    const { db, captured } = makeDb({ platform_configurations: [row("transcripts_settings")] });
    await mutations.platform_configurationsCreateOne(null, { input: input("other_setting") }, ctx(db, ordinary), {});
    expect(captured.inserted).toHaveLength(1);
    const outcome = await mutations.platform_configurationsUpdateOneById(null, { id: "c1", input: { config_value: "{}" } }, ctx(db, ordinary), {}).then(() => "ok", (e: Error) => e.message);
    expect(outcome).not.toMatch(refusal);
  });
});

describe("variablesCreateOne needs the variables right", () => {
  const variablesTable: any = {
    name: { singular: "variable", plural: "variables" },
    type: "variables",
    RBAC: true,
    fields: [
      { name: "name", type: "text" },
      { name: "value", type: "text" },
    ],
  };
  const mutations: any = createMutations(variablesTable, [], [], [], {} as any);
  const refusal = /Access control error: no role found for current user or no access to entity type/;
  const input = () => ({ name: "EXAMPLE_TOKEN", value: "v" });

  it.each([
    ["a role with variables read", { id: 3, super_admin: false, role: { id: "r", variables: "read" } }],
    ["a role without the right", { id: 3, super_admin: false, role: { id: "r", agents: "write" } }],
    ["no role", { id: 3, super_admin: false }],
  ])("refuses %s, upsert included", async (_label, user) => {
    for (const upsert of [false, true]) {
      const { db, captured } = makeDb({});
      await expect(mutations.variablesCreateOne(null, { upsert, input: input() }, ctx(db, user), {})).rejects.toThrow(refusal);
      expect(captured.inserted).toHaveLength(0);
    }
  });

  it("allows variables write and a super admin", async () => {
    for (const user of [ordinary, superAdmin]) {
      const { db, captured } = makeDb({});
      await mutations.variablesCreateOne(null, { upsert: false, input: input() }, ctx(db, user), {});
      expect(captured.inserted).toHaveLength(1);
    }
  });
});
