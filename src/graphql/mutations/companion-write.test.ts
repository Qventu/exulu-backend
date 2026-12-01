// Companion writes: only explicit rbac grants, and the rights fields are locked.
// Mock set copied from api-writes-guard.test.ts (jest.mock calls hoist above the import).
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

const itemsTable: any = {
  name: { singular: "sea_variations_items", plural: "sea_variations_items" },
  id: "sea_variations",
  type: "items",
  RBAC: true,
  fields: [],
};
// A context without an embedder: postprocessUpdate returns early.
const contexts: any[] = [{ id: "sea_variations", embedder: undefined }];
const mutations = createMutations(itemsTable, contexts, [], [], {} as any);
const update = (mutations as any)["sea_variations_itemsUpdateOneById"];

/**
 * Fake db: serves the row's rights columns, evaluates the rbac
 * where-clauses against the given grants, and records writes.
 */
function makeDb(row: { rights_mode: string; created_by?: string }, grants: any[]) {
  const updates: any[] = [];
  const matches = (r: any, cond: any) => Object.entries(cond).every(([k, v]) => r[k] === v);
  const rbac = (rows: any[]): any => ({
    where: (arg: any) => {
      if (typeof arg === "function") {
        const alts: any[] = [];
        const inner: any = {};
        inner.where = (c: any) => (alts.push(c), inner);
        inner.orWhere = (c: any) => (alts.push(c), inner);
        arg.call(inner);
        return rbac(rows.filter((r) => alts.some((a) => matches(r, a))));
      }
      return rbac(rows.filter((r) => matches(r, arg)));
    },
    andWhere(arg: any) {
      return this.where(arg);
    },
    first: async () => rows[0],
  });
  const item = (): any => {
    const q: any = {
      select: () => q,
      where: () => q,
      first: async () => ({ id: "row1", ...row }),
      columnInfo: async () => ({ id: {} }),
      update: async (v: any) => void updates.push(v),
    };
    return q;
  };
  const table = (t: string) => (t === "rbac" ? rbac(grants.map((g) => ({ entity: "sea_variations_items", target_resource_id: "row1", ...g }))) : item());
  const db: any = Object.assign((t: string) => table(t), { from: (t: string) => table(t) });
  return { db, updates };
}

const user = { id: 5, super_admin: false, team: "t1", role: "r1", via_companion: true };
const teamWrite = { access_type: "Team", team_id: "t1", rights: "write" };
const ctx = (db: any, u: any = user) => ({ db, user: u, req: {} });
const run = (db: any, input: any, u?: any) => update(null, { id: "row1", input }, ctx(db, u), {});

beforeEach(() => {
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("UpdateOneById via companion", () => {
  it("writes a content field when a team grant exists", async () => {
    const { db, updates } = makeDb({ rights_mode: "teams", created_by: "7" }, [teamWrite]);
    await run(db, { subject: "x" });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ subject: "x" });
  });

  it.each([
    ["rights_mode", { subject: "x", rights_mode: "teams" }],
    ["RBAC null", { RBAC: null }],
    ["created_by", { created_by: 7 }],
    ["rights_mode set to its current value", { rights_mode: "teams" }],
    ["id", { subject: "x", id: "other" }],
  ])("refuses an input carrying %s before any write", async (_n, input) => {
    const { db, updates } = makeDb({ rights_mode: "teams", created_by: "7" }, [teamWrite]);
    await expect(run(db, input)).rejects.toThrow(
      "Access rights of a row cannot be changed through the companion server.",
    );
    expect(updates).toHaveLength(0);
  });

  it("refuses generateEmbeddings: true before any write", async () => {
    const { db, updates } = makeDb({ rights_mode: "teams", created_by: "7" }, [teamWrite]);
    await expect(
      update(null, { id: "row1", input: { subject: "x" }, generateEmbeddings: true }, ctx(db), {}),
    ).rejects.toThrow("Embedding generation cannot be requested through the companion server.");
    expect(updates).toHaveLength(0);
  });

  it("allows generateEmbeddings: false", async () => {
    const { db, updates } = makeDb({ rights_mode: "teams", created_by: "7" }, [teamWrite]);
    await update(null, { id: "row1", input: { subject: "x" }, generateEmbeddings: false }, ctx(db), {});
    expect(updates).toHaveLength(1);
  });

  it("refuses a public row without a grant", async () => {
    const { db, updates } = makeDb({ rights_mode: "public" }, []);
    await expect(run(db, { subject: "x" })).rejects.toThrow("Insufficient permissions");
    expect(updates).toHaveLength(0);
  });

  it("refuses a super admin without a grant", async () => {
    const { db, updates } = makeDb({ rights_mode: "public" }, []);
    await expect(run(db, { subject: "x" }, { ...user, super_admin: true })).rejects.toThrow("Insufficient permissions");
    expect(updates).toHaveLength(0);
  });

  it("refuses the creator of a private row without a grant", async () => {
    const { db } = makeDb({ rights_mode: "private", created_by: "5" }, []);
    await expect(run(db, { subject: "x" })).rejects.toThrow("Insufficient permissions");
  });

  it("refuses a read grant", async () => {
    const { db } = makeDb({ rights_mode: "teams" }, [{ ...teamWrite, rights: "read" }]);
    await expect(run(db, { subject: "x" })).rejects.toThrow("Insufficient permissions");
  });

  it("accepts a user grant on a users row and a role grant on a roles row", async () => {
    for (const [mode, g] of [
      ["users", { access_type: "User", user_id: 5, rights: "write" }],
      ["roles", { access_type: "Role", role_id: "r1", rights: "write" }],
    ] as const) {
      const { db, updates } = makeDb({ rights_mode: mode }, [g]);
      await run(db, { subject: "x" });
      expect(updates).toHaveLength(1);
    }
  });

  // rbac rows survive a change of rights_mode: a grant whose kind the row's
  // rights_mode does not name is stale and gives nothing (as for reads).
  it.each([
    ["a stale team grant on a private row", "private", teamWrite],
    ["a stale team grant on a public row", "public", teamWrite],
    ["a user grant on a teams row", "teams", { access_type: "User", user_id: 5, rights: "write" }],
    ["a role grant on a teams row", "teams", { access_type: "Role", role_id: "r1", rights: "write" }],
  ])("refuses %s", async (_n, mode, g) => {
    const { db, updates } = makeDb({ rights_mode: mode }, [g]);
    await expect(run(db, { subject: "x" })).rejects.toThrow("Insufficient permissions");
    expect(updates).toHaveLength(0);
  });

  it("gives a user without team and without role nothing from team/role grants", async () => {
    const { db, updates } = makeDb({ rights_mode: "teams" }, [
      teamWrite,
      { access_type: "Role", role_id: "r1", rights: "write" },
    ]);
    const bare = { id: 5, super_admin: false, via_companion: true };
    await expect(run(db, { subject: "x" }, bare)).rejects.toThrow("Insufficient permissions");
    expect(updates).toHaveLength(0);
  });

  it("refuses a table without RBAC", async () => {
    const plain = createMutations({ ...itemsTable, RBAC: false }, contexts, [], [], {} as any) as any;
    const { db, updates } = makeDb({ rights_mode: "public" }, []);
    await expect(
      plain["sea_variations_itemsUpdateOneById"](null, { id: "row1", input: { subject: "x" } }, ctx(db), {}),
    ).rejects.toThrow("Insufficient permissions");
    expect(updates).toHaveLength(0);
  });
});

describe("UpdateOneById without via_companion (unchanged)", () => {
  const plainUser = { id: 5, super_admin: false, team: "t1", role: "r1" };

  it("lets a user edit a public row and does not refuse rights fields", async () => {
    const { db, updates } = makeDb({ rights_mode: "public" }, []);
    await run(db, { subject: "x", rights_mode: "teams" }, plainUser);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ subject: "x", rights_mode: "teams" });
  });

  it("lets a team grant edit, and strips created_by silently", async () => {
    const { db, updates } = makeDb({ rights_mode: "teams", created_by: "7" }, [teamWrite]);
    await run(db, { subject: "x", created_by: 9 }, plainUser);
    expect(updates[0]).not.toHaveProperty("created_by");
  });

  it("does not refuse an id in the input or generateEmbeddings: true", async () => {
    const { db, updates } = makeDb({ rights_mode: "public" }, []);
    await update(
      null,
      { id: "row1", input: { subject: "x", id: "row1" }, generateEmbeddings: true },
      ctx(db, plainUser),
      {},
    );
    expect(updates).toHaveLength(1);
  });

  it("still lets a super admin edit a private row of someone else", async () => {
    const { db, updates } = makeDb({ rights_mode: "private", created_by: "7" }, []);
    await run(db, { subject: "x" }, { ...plainUser, super_admin: true });
    expect(updates).toHaveLength(1);
  });
});
