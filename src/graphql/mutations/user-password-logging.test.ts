// The user mutations must never write a password, or its hash, to the console.
// Mock set copied from companion-write.test.ts.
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

const PLAIN = "Correct-Horse-Battery-9f3a";

const usersTable: any = {
  name: { singular: "user", plural: "users" },
  id: "users",
  type: "users",
  RBAC: false,
  fields: [],
};
const mutations: any = createMutations(usersTable, [], [], [], {} as any);

/** Fake db that records what is written to the users table. */
function makeDb() {
  const written: any[] = [];
  const q: any = {};
  const chain = ["select", "where", "from", "andWhere", "returning"];
  chain.forEach((m) => (q[m] = () => q));
  q.first = async () => ({ id: 1 });
  q.columnInfo = async () => ({ id: {} });
  q.insert = (v: any) => (written.push(v), q);
  q.update = (v: any) => (written.push(v), q);
  // `await insert` / `await update(...).returning()` resolve to the row list.
  q.then = (res: any, rej: any) => Promise.resolve([{ id: 1 }]).then(res, rej);
  const db: any = Object.assign(() => q, { from: () => q, fn: { uuid: () => "uuid" } });
  return { db, written };
}

const admin = { id: 1, super_admin: true };
const spies = () =>
  (["log", "info", "warn", "error"] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));

const calls = {
  CreateOne: (db: any) =>
    mutations.usersCreateOne(null, { input: { email: "A@B.de", password: PLAIN } }, { db, user: admin, req: {} }, {}),
  UpdateOne: (db: any) =>
    mutations.usersUpdateOne(
      null,
      { where: [{ id: { eq: 1 } }], input: { password: PLAIN } },
      { db, user: admin, req: {} },
      {},
    ),
  UpdateOneById: (db: any) =>
    mutations.usersUpdateOneById(null, { id: 1, input: { password: PLAIN } }, { db, user: admin, req: {} }, {}),
};

beforeEach(() => {
  (applyFilters as jest.Mock).mockImplementation((q: any) => q);
});
afterEach(() => jest.restoreAllMocks());

describe.each(Object.keys(calls) as (keyof typeof calls)[])("users %s", (name) => {
  it("never passes the password or its hash to the console", async () => {
    const consoleSpies = spies();
    const { db, written } = makeDb();
    await calls[name](db);

    // The write itself still carries a bcrypt hash (behaviour unchanged).
    const hash = written.map((w) => w.password).find(Boolean);
    expect(hash).toMatch(/^\$2[aby]\$/);

    const printed = consoleSpies
      .flatMap((s) => s.mock.calls)
      .map((args) => args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "))
      .join("\n");
    expect(printed).not.toContain(PLAIN);
    expect(printed).not.toContain(hash);
  });
});
