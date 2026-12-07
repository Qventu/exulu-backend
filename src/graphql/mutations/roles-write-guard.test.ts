/**
 * The roles table carries the rights matrix every other permission check
 * reads (role.agents, role.users, role.api, ...). It is not an RBAC table
 * and is not in validateWriteAccess's entity-type list, so without its own
 * guard any logged-in user could rewrite their own role through the generic
 * mutations. Writes are reserved for super admins and users:write.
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

import { createMutations } from "./index";

const rolesTable: any = {
  name: { singular: "role", plural: "roles" },
  type: "roles",
  fields: [],
};

function makeDb() {
  const q: any = {
    select: () => q,
    where: () => q,
    first: async () => ({ id: "r", name: "editor" }),
  };
  return Object.assign(() => q, { from: () => q });
}

const mutations = createMutations(rolesTable, [], [], [], {} as any) as any;
const ROLE_WRITES = [
  "rolesCreateOne",
  "rolesCopyOneById",
  "rolesUpdateOne",
  "rolesUpdateOneById",
  "rolesRemoveOneById",
  "rolesRemoveOne",
];
const GUARD_MESSAGE = "Only super admins or users with users write access can change roles.";
const ARGS = { id: "r", where: {}, input: { agents: "write" } };

const call = (key: string, user: any) =>
  mutations[key](null, { ...ARGS, input: { ...ARGS.input } }, { db: makeDb(), user, req: {} }, {});

describe("roles write guard", () => {
  it.each(ROLE_WRITES)("%s is registered", (key) => {
    expect(typeof mutations[key]).toBe("function");
  });

  it.each(ROLE_WRITES)("%s refuses a user without users:write", async (key) => {
    const user = { id: 2, super_admin: false, role: { id: "r", agents: "write", users: "read" } };
    await expect(call(key, user)).rejects.toThrow(GUARD_MESSAGE);
  });

  it.each(ROLE_WRITES)("%s refuses a user whose role was not hydrated", async (key) => {
    await expect(call(key, { id: 2, super_admin: false, role: "r" })).rejects.toThrow(GUARD_MESSAGE);
  });

  it.each(ROLE_WRITES)("%s lets a users:write user past the guard", async (key) => {
    const user = { id: 2, super_admin: false, role: { id: "r", users: "write" } };
    // The mock db cannot complete a write; what matters is that whatever
    // happens next is not the guard's refusal.
    const outcome = await call(key, user).then(
      () => "ok",
      (e: Error) => e.message,
    );
    expect(outcome).not.toContain(GUARD_MESSAGE);
  });

  it.each(ROLE_WRITES)("%s lets a super admin past the guard", async (key) => {
    const outcome = await call(key, { id: 1, super_admin: true }).then(
      () => "ok",
      (e: Error) => e.message,
    );
    expect(outcome).not.toContain(GUARD_MESSAGE);
  });
});
