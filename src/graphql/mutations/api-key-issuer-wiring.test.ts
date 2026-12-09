/**
 * End-to-end wiring of the API-key issuer rules into the generic users
 * mutations, against a mocked db. The rules themselves are unit-tested in
 * utilities/api-key-issuer-rules.test.ts; these tests prove each users write
 * entry point actually runs them, and that what reaches the db is what the
 * rules returned.
 */

// Mock the heavy graph mutations/index.ts imports (same approach as
// get-items-rbac.test.ts) — jest.mock calls are hoisted above the import.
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

import bcrypt from "bcryptjs";
import { createMutations } from "./index";
import { applyFilters } from "@SRC/graphql/resolvers/apply-filters.ts";

// The shared mock returns undefined; the where-based mutations need the
// builder back. Which row a filter "finds" is decided by makeDb.
(applyFilters as jest.Mock).mockImplementation((query: any) => query);

const usersTable: any = {
  name: { singular: "user", plural: "users" },
  type: "users",
  fields: [
    { name: "id", type: "number" },
    { name: "agent_ids", type: "json" },
  ],
};

const OWN = "role-own";
const OTHER = "role-other";
const ACCESS_ERROR =
  "Access control error: no role found for current user or no access to entity type.";

const keyIssuer = { id: 2, type: "user", super_admin: false, role: { id: OWN, api: "write" } };
const roleAssigner = {
  id: 3,
  type: "user",
  super_admin: false,
  role: { id: OWN, api: "write", users: "write" },
};
const plainUser = { id: 4, type: "user", super_admin: false, role: { id: OWN, agents: "write" } };
const superAdmin = { id: 1, type: "user", super_admin: true };

interface World {
  /** The users row any lookup resolves to. */
  user?: Record<string, unknown>;
  /** Agent ids the caller can read. */
  readableAgents?: string[];
  /** Whether a roles lookup finds a row. */
  roleExists?: boolean;
}

// Chainable knex-like mock that records every write.
function makeDb(world: World = {}) {
  const writes: { op: string; table: string; values?: any }[] = [];
  const query = (table: string) => {
    let agentFilter: string[] = [];
    const q: any = {
      select: () => q,
      where: () => q,
      andWhere: () => q,
      whereIn: (_col: string, ids: string[]) => {
        agentFilter = ids;
        return q;
      },
      columnInfo: async () => ({}),
      first: async () => {
        if (table === "users") return world.user;
        if (table === "roles") return world.roleExists === false ? undefined : { id: OWN };
        return undefined;
      },
      insert: (values: any) => {
        writes.push({ op: "insert", table, values });
        return q;
      },
      onConflict: () => q,
      merge: () => q,
      returning: async () => [{ id: 99 }],
      update: async (values: any) => {
        writes.push({ op: "update", table, values });
        return 1;
      },
      del: async () => {
        writes.push({ op: "delete", table });
        return 1;
      },
      // Awaiting the builder itself: only the agents readability lookup does.
      then: (resolve: (rows: any[]) => void) =>
        resolve(
          table === "agents"
            ? agentFilter.filter((id) => (world.readableAgents ?? []).includes(id)).map((id) => ({ id }))
            : [],
        ),
    };
    return q;
  };
  const db: any = Object.assign((table: string) => query(table), {
    from: (table: string) => query(table),
    fn: { uuid: () => "generated-uuid" },
  });
  return { db, writes };
}

const mutations = createMutations(usersTable, [], [], [], {} as any) as any;

/** Runs a mutation; resolves to "ok" or the error message. Later, unmocked
 * post-processing may fail on the fake db — tests assert on the writes. */
async function run(key: string, args: any, db: any, user: any): Promise<string> {
  return mutations[key](null, args, { db, user, req: {} }, {}).then(
    () => "ok",
    (e: Error) => e.message,
  );
}

const newKey = {
  firstname: "vicoach-labs",
  type: "api",
  apikey: "hash/vicoach-labs",
  email: "Hash@Exulu-Api-User.com",
};

describe("usersCreateOne for a non-super-admin", () => {
  it("lets an api:write user create an agents-scoped key, never as super admin", async () => {
    const { db, writes } = makeDb({ readableAgents: ["a1"] });
    await run("usersCreateOne", { input: { ...newKey, scope_mode: "agents", agent_ids: ["a1"], super_admin: false } }, db, keyIssuer);
    const insert = writes.find((w) => w.op === "insert" && w.table === "users");
    expect(insert?.values).toMatchObject({
      type: "api",
      scope_mode: "agents",
      super_admin: false,
      agent_ids: JSON.stringify(["a1"]),
      email: "hash@exulu-api-user.com",
    });
    expect(insert?.values).not.toHaveProperty("role");
  });

  it("gives a role-scoped key the issuer's own role", async () => {
    const { db, writes } = makeDb();
    await run("usersCreateOne", { input: { ...newKey, scope_mode: "admin" } }, db, keyIssuer);
    expect(writes.find((w) => w.op === "insert")?.values).toMatchObject({ role: OWN, super_admin: false });
  });

  it("refuses super_admin: true and writes nothing", async () => {
    const { db, writes } = makeDb();
    const outcome = await run("usersCreateOne", { input: { ...newKey, scope_mode: "admin", super_admin: true } }, db, keyIssuer);
    expect(outcome).toBe('Field "super_admin" cannot be set on an API key by a non-super-admin.');
    expect(writes).toEqual([]);
  });

  it("refuses an agent the issuer cannot read and writes nothing", async () => {
    const { db, writes } = makeDb({ readableAgents: ["a1"] });
    const outcome = await run("usersCreateOne", { input: { ...newKey, scope_mode: "agents", agent_ids: ["a1", "secret"] } }, db, keyIssuer);
    expect(outcome).toBe("API key can only be scoped to agents you have access to.");
    expect(writes).toEqual([]);
  });

  it("refuses a foreign role without users:write", async () => {
    const { db, writes } = makeDb();
    const outcome = await run("usersCreateOne", { input: { ...newKey, scope_mode: "admin", role: OTHER } }, db, keyIssuer);
    expect(outcome).toBe("You can only issue API keys with your own role.");
    expect(writes).toEqual([]);
  });

  it("refuses a user without the api right", async () => {
    const { db, writes } = makeDb();
    const outcome = await run("usersCreateOne", { input: { ...newKey, scope_mode: "admin" } }, db, plainUser);
    expect(outcome).toBe("You are not authorized to manage API keys.");
    expect(writes).toEqual([]);
  });

  it("keeps creating human users reserved for super admins", async () => {
    const { db, writes } = makeDb();
    const outcome = await run("usersCreateOne", { input: { firstname: "x", email: "x@y.z", type: "user" } }, db, roleAssigner);
    expect(outcome).toBe("You are not authorized to create users");
    expect(writes).toEqual([]);
  });

  it("leaves a super admin's input alone, including super_admin: true", async () => {
    const { db, writes } = makeDb();
    await run("usersCreateOne", { input: { ...newKey, scope_mode: "admin", super_admin: true, role: OTHER } }, db, superAdmin);
    expect(writes.find((w) => w.op === "insert")?.values).toMatchObject({ super_admin: true, role: OTHER });
  });
});

describe("usersCopyOneById", () => {
  it("is reserved for super admins: a copy would clone a key's rights", async () => {
    const { db, writes } = makeDb({ user: { id: 10, type: "api", super_admin: true } });
    const outcome = await run("usersCopyOneById", { id: 10 }, db, roleAssigner);
    expect(outcome).toBe("You are not authorized to create users");
    expect(writes).toEqual([]);
  });
});

const storedKey = { id: 10, type: "api", super_admin: false, scope_mode: "admin", role: OWN };
const storedSuperKey = { ...storedKey, id: 11, super_admin: true };
const storedHuman = { id: 20, type: "user", super_admin: false, role: OWN };

describe.each([
  ["usersUpdateOneById", (id: number, input: any) => ({ id, input })],
  ["usersUpdateOne", (id: number, input: any) => ({ where: [{ id: { eq: id } }], input })],
])("%s for a non-super-admin", (key, args) => {
  it("lets an api:write user without users:write change a key's attribution", async () => {
    const { db, writes } = makeDb({ user: storedKey });
    await run(key, args(10, { project: "p1" }), db, keyIssuer);
    expect(writes.find((w) => w.op === "update" && w.table === "users")?.values).toMatchObject({ project: "p1" });
  });

  it("refuses moving a key into a team the issuer is not in", async () => {
    const { db, writes } = makeDb({ user: storedKey });
    const outcome = await run(key, args(10, { team: "team-b" }), db, keyIssuer);
    expect(outcome).toBe("You can only put an API key in your own team.");
    expect(writes).toEqual([]);
  });

  it("refuses any change to a super-admin key", async () => {
    const { db, writes } = makeDb({ user: storedSuperKey });
    const outcome = await run(key, args(11, { team: "t1" }), db, roleAssigner);
    expect(outcome).toBe("Only super admins can change this key.");
    expect(writes).toEqual([]);
  });

  it("refuses replacing the key secret", async () => {
    const { db, writes } = makeDb({ user: storedKey });
    const outcome = await run(key, args(10, { apikey: "other/secret" }), db, roleAssigner);
    expect(outcome).toBe('Field "apikey" cannot be set on an API key by a non-super-admin.');
    expect(writes).toEqual([]);
  });

  it("refuses a foreign role without users:write", async () => {
    const { db, writes } = makeDb({ user: storedKey });
    const outcome = await run(key, args(10, { role: OTHER }), db, keyIssuer);
    expect(outcome).toBe("You can only issue API keys with your own role.");
    expect(writes).toEqual([]);
  });

  it("lets a users:write user assign a different role", async () => {
    const { db, writes } = makeDb({ user: storedKey });
    await run(key, args(10, { role: OTHER }), db, roleAssigner);
    const update = writes.find((w) => w.op === "update")?.values;
    expect(update).toMatchObject({ role: OTHER });
    expect(update).not.toHaveProperty("super_admin");
  });

  it("refuses a user with neither right", async () => {
    const { db, writes } = makeDb({ user: storedKey });
    const outcome = await run(key, args(10, { team: "t1" }), db, plainUser);
    expect(outcome).toBe("You are not authorized to manage API keys.");
    expect(writes).toEqual([]);
  });

  it("keeps human user rows on the existing users:write gate", async () => {
    const { db, writes } = makeDb({ user: storedHuman });
    const outcome = await run(key, args(20, { firstname: "x" }), db, keyIssuer);
    expect(outcome).toBe(ACCESS_ERROR);
    expect(writes).toEqual([]);
  });

  it("does not apply key rules to a super admin", async () => {
    const { db, writes } = makeDb({ user: storedSuperKey });
    await run(key, args(11, { apikey: "rotated/secret" }), db, superAdmin);
    expect(writes.find((w) => w.op === "update")?.values).toMatchObject({ apikey: "rotated/secret" });
  });
});

describe.each([
  ["usersRemoveOneById", (id: number) => ({ id })],
  ["usersRemoveOne", (id: number) => ({ where: [{ id: { eq: id } }] })],
])("%s for a non-super-admin", (key, args) => {
  it("lets an api:write user without users:write delete a key", async () => {
    const { db, writes } = makeDb({ user: storedKey });
    await run(key, args(10), db, keyIssuer);
    expect(writes).toContainEqual({ op: "delete", table: "users" });
  });

  it("refuses deleting a super-admin key", async () => {
    const { db, writes } = makeDb({ user: storedSuperKey });
    const outcome = await run(key, args(11), db, roleAssigner);
    expect(outcome).toBe("Only super admins can delete this key.");
    expect(writes).toEqual([]);
  });

  it("keeps human user rows on the existing users:write gate", async () => {
    const { db, writes } = makeDb({ user: storedHuman });
    const outcome = await run(key, args(20), db, keyIssuer);
    expect(outcome).toBe(ACCESS_ERROR);
    expect(writes).toEqual([]);
  });
});

describe("a user id that does not exist", () => {
  it("is reported by the existing path, without a crash in the key rules", async () => {
    const { db, writes } = makeDb({ user: undefined });
    const outcome = await run("usersRemoveOneById", { id: 404 }, db, keyIssuer);
    expect(outcome).toBe(ACCESS_ERROR);
    expect(writes).toEqual([]);
  });
});

describe("apiKeysCreateOne", () => {
  /** Resolves to the payload, or to the error message. */
  const create = (input: any, db: any, user: any): Promise<any> =>
    mutations.apiKeysCreateOne(null, { input }, { db, user, req: {} }, {}).catch((e: Error) => e.message);

  it("stores a hash of the key it returns, bounded by the issuer rules", async () => {
    const { db, writes } = makeDb();
    const result = await create({ name: "Vicoach Labs", scope_mode: "admin" }, db, keyIssuer);
    const insert = writes.find((w) => w.op === "insert" && w.table === "users")?.values;

    expect(result.key).toMatch(/^sk_[a-z0-9]{13}_[a-z0-9]{13}\/vicoach_labs$/);
    expect(result.item).toBeDefined();
    expect(insert).toMatchObject({ type: "api", firstname: "Vicoach Labs", role: OWN, super_admin: false });

    const plain = result.key.slice(0, result.key.lastIndexOf("/"));
    const hash = insert.apikey.slice(0, insert.apikey.lastIndexOf("/"));
    expect(insert.apikey.endsWith("/vicoach_labs")).toBe(true);
    expect(await bcrypt.compare(plain, hash)).toBe(true);
    expect(insert.email).toBe(`${hash.toLowerCase()}@exulu-api-user.com`);
    expect(JSON.stringify(insert)).not.toContain(plain);
  });

  it("refuses what usersCreateOne refuses, and writes nothing", async () => {
    const { db, writes } = makeDb();
    expect(await create({ name: "x", scope_mode: "admin", super_admin: true }, db, keyIssuer)).toBe(
      'Field "super_admin" cannot be set on an API key by a non-super-admin.',
    );
    expect(await create({ name: "x", scope_mode: "admin", role: OTHER }, db, keyIssuer)).toBe(
      "You can only issue API keys with your own role.",
    );
    expect(await create({ name: "x", scope_mode: "admin" }, db, plainUser)).toBe(
      "You are not authorized to manage API keys.",
    );
    expect(await create({ name: "x", scope_mode: "admin" }, db, { ...keyIssuer, type: "api" })).toBe(
      "You are not authorized to manage API keys.",
    );
    expect(writes).toEqual([]);
  });

  it("cannot be used to set fields the input does not have", async () => {
    const { db, writes } = makeDb();
    const outcome = await create({ name: "x", scope_mode: "admin", password: "p" }, db, keyIssuer);
    expect(outcome).toBe('Field "password" cannot be set on an API key by a non-super-admin.');
    expect(writes).toEqual([]);
  });

  it("needs a signed-in caller and a name", async () => {
    const { db, writes } = makeDb();
    expect(await create({ name: "x", scope_mode: "admin" }, db, undefined)).toBe(
      "Authentication required to create an API key.",
    );
    expect(await create({ scope_mode: "admin" }, db, keyIssuer)).toBe("An API key needs a name.");
    expect(writes).toEqual([]);
  });

  it("lets a super admin issue a super-admin key, but not an empty one", async () => {
    const { db, writes } = makeDb();
    expect(await create({ name: "x", scope_mode: "admin" }, db, superAdmin)).toBe(
      "An API key with role scope needs a role.",
    );
    expect(writes).toEqual([]);

    const result = await create({ name: "x", scope_mode: "admin", super_admin: true }, db, superAdmin);
    expect(result.key).toMatch(/^sk_/);
    expect(writes.find((w) => w.op === "insert")?.values).toMatchObject({ type: "api", super_admin: true });
  });
});
