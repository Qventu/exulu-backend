/**
 * A signed-in user may write a fixed set of preference columns on their OWN
 * users row without `users: write` (USER_SELF_SERVICE_FIELDS). These tests run
 * the two generic update mutations end to end against a mocked db; the
 * decision itself is unit-tested in utilities/user-self-service.test.ts.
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
// The row lookup itself is not under test: the mocked db decides which row a
// `where` "resolves" to (see makeDb).
jest.mock("@SRC/graphql/resolvers/apply-filters.ts", () => ({
  applyFilters: jest.fn((query: any) => query),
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

const ACCESS_ERROR =
  "Access control error: no role found for current user or no access to entity type.";

const usersTable: any = {
  name: { singular: "user", plural: "users" },
  type: "users",
  fields: [
    { name: "favourite_agents", type: "json" },
    { name: "personal_system_prompt", type: "longText" },
    { name: "role", type: "uuid" },
    { name: "super_admin", type: "boolean" },
  ],
};

// Chainable knex-like mock. `resolvedId` is the id of the row a filter lookup
// (UpdateOne) returns; every `.update()` is captured with the where clause it
// ran under, so a test can assert both that a write happened and on which row.
function makeDb(resolvedId: number | string = 7) {
  const updates: Array<{ where: any; values: any }> = [];
  const query = () => {
    let where: any;
    const q: any = {
      select: () => q,
      where: (arg: any) => {
        where = arg;
        return q;
      },
      first: async () => ({ id: where?.id ?? resolvedId }),
      columnInfo: async () => ({ id: {}, favourite_agents: {} }),
      update: (values: any) => {
        updates.push({ where, values });
        return q;
      },
      returning: async () => [{ id: where?.id }],
      then: (resolve: any) => resolve(undefined),
    };
    return q;
  };
  const db: any = Object.assign(() => query(), { from: () => query() });
  return { db, updates };
}

const makeContext = (db: any, user: any) => ({ db, user, req: {} });

const mutations = createMutations(usersTable, [], [], [], {} as any);
const updateById = mutations["usersUpdateOneById"];
const updateOne = mutations["usersUpdateOne"];

// A regular signed-in user whose role may read users, not write them.
const member = { id: 7, type: "user", super_admin: false, role: { id: "r1", users: "read" } };

describe("users self-service writes: usersUpdateOneById", () => {
  it("lets a user without users:write save a favourite on their own row", async () => {
    const { db, updates } = makeDb();
    await updateById(
      null,
      { id: "7", input: { favourite_agents: ["a1"] } },
      makeContext(db, member),
      {},
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].where).toEqual({ id: "7" });
    expect(updates[0].values.favourite_agents).toBe(JSON.stringify(["a1"]));
  });

  it("lets a user without any role save their personal system prompt", async () => {
    const { db, updates } = makeDb();
    await updateById(
      null,
      { id: 7, input: { personal_system_prompt: "Answer briefly." } },
      makeContext(db, { ...member, role: undefined }),
      {},
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].values.personal_system_prompt).toBe("Answer briefly.");
  });

  it.each([
    ["role", { favourite_agents: [], role: "00000000-0000-4000-8000-000000000000" }],
    ["super_admin", { favourite_agents: [], super_admin: true }],
    ["RBAC", { favourite_agents: [], RBAC: {} }],
  ])("rejects the own row when the input also carries %s", async (_name, input) => {
    const { db, updates } = makeDb();
    await expect(
      updateById(null, { id: "7", input }, makeContext(db, member), {}),
    ).rejects.toThrow(ACCESS_ERROR);
    expect(updates).toHaveLength(0);
  });

  it("rejects allowlisted fields on another user's row", async () => {
    const { db, updates } = makeDb();
    await expect(
      updateById(null, { id: "8", input: { favourite_agents: [] } }, makeContext(db, member), {}),
    ).rejects.toThrow(ACCESS_ERROR);
    expect(updates).toHaveLength(0);
  });

  it("does not apply to an API key", async () => {
    const { db, updates } = makeDb();
    await expect(
      updateById(
        null,
        { id: "7", input: { favourite_agents: [] } },
        makeContext(db, { ...member, type: "api" }),
        {},
      ),
    ).rejects.toThrow(ACCESS_ERROR);
    expect(updates).toHaveLength(0);
  });

  it("leaves a user with users:write unchanged: any row, any field", async () => {
    const { db, updates } = makeDb();
    const admin = { ...member, role: { id: "r2", users: "write" } };
    await updateById(
      null,
      { id: "8", input: { role: "00000000-0000-4000-8000-000000000000" } },
      makeContext(db, admin),
      {},
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].where).toEqual({ id: "8" });
  });

  it("leaves a super admin unchanged", async () => {
    const { db, updates } = makeDb();
    await updateById(
      null,
      { id: "8", input: { role: "00000000-0000-4000-8000-000000000000" } },
      makeContext(db, { id: 1, super_admin: true }),
      {},
    );
    expect(updates).toHaveLength(1);
  });
});

describe("users self-service writes: usersUpdateOne", () => {
  it("lets a user without users:write save a favourite when the filter pins their own id", async () => {
    const { db, updates } = makeDb(7);
    await updateOne(
      null,
      { where: [{ id: { eq: 7 } }], input: { favourite_agents: ["a1"] } },
      makeContext(db, member),
      {},
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].where).toEqual({ id: 7 });
  });

  it("rejects when the input also carries a forbidden field", async () => {
    const { db, updates } = makeDb(7);
    await expect(
      updateOne(
        null,
        { where: [{ id: { eq: 7 } }], input: { favourite_agents: [], super_admin: true } },
        makeContext(db, member),
        {},
      ),
    ).rejects.toThrow(ACCESS_ERROR);
    expect(updates).toHaveLength(0);
  });

  it("rejects a filter that pins another user's id", async () => {
    const { db, updates } = makeDb(8);
    await expect(
      updateOne(
        null,
        { where: [{ id: { eq: 8 } }], input: { favourite_agents: [] } },
        makeContext(db, member),
        {},
      ),
    ).rejects.toThrow(ACCESS_ERROR);
    expect(updates).toHaveLength(0);
  });

  it.each([
    ["no filter at all", undefined],
    ["an empty filter", []],
    ["a filter on another column", [{ email: { eq: "someone@example.com" } }]],
    ["an extra filter next to the own id", [{ id: { eq: 7 } }, { email: { contains: "a" } }]],
    ["an or group over ids", [{ id: { or: [{ eq: 7 }, { eq: 8 }] } }]],
  ])(
    "rejects %s, even when it happens to resolve to the caller's own row",
    async (_name, where) => {
      const { db, updates } = makeDb(7);
      await expect(
        updateOne(null, { where, input: { favourite_agents: [] } }, makeContext(db, member), {}),
      ).rejects.toThrow(ACCESS_ERROR);
      expect(updates).toHaveLength(0);
    },
  );

  it("leaves a user with users:write unchanged", async () => {
    const { db, updates } = makeDb(8);
    const admin = { ...member, role: { id: "r2", users: "write" } };
    await updateOne(
      null,
      { where: [{ email: { eq: "someone@example.com" } }], input: { role: null } },
      makeContext(db, admin),
      {},
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].where).toEqual({ id: 8 });
  });
});
