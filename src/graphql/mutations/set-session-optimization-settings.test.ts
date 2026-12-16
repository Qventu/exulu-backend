/**
 * Authorisation gate for setSessionOptimizationSettings.
 *
 * Review focus: the settings page sits behind a menu entry every
 * user sees, so the UI-level check is not the protection — this server-side
 * super_admin gate (createMutations in ./index) is. Calls the real resolver
 * returned by createMutations (same harness as validate-write-access.test.ts)
 * rather than re-implementing the check, so a regression in the actual gate
 * fails this test.
 */

// Mock the heavy graph mutations/index.ts imports (same approach as
// validate-write-access.test.ts / get-items-rbac.test.ts) — jest.mock calls
// are hoisted above the import.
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

const first = jest.fn();
const merge = jest.fn();
// Stateful stand-in for the row: whatever was inserted is what the next read sees.
let stored: { config_value: string } | undefined;
const insert = jest.fn((row: { config_value: string }) => ({
  onConflict: () => ({
    merge: async () => {
      merge();
      stored = { config_value: row.config_value };
    },
  }),
}));
jest.mock("@SRC/postgres/client", () => ({
  postgresClient: async () => ({
    db: {
      from: () => ({
        where: () => ({ first }),
        insert: (...args: unknown[]) => (insert as any)(...args),
      }),
    },
  }),
}));

let licensed = true;
jest.mock("@EE/session-optimization/licence", () => ({
  sessionOptimizationLicensed: () => licensed,
}));

import { createMutations } from "./index";

const dummyTable: any = {
  name: { singular: "session_optimization_dummy", plural: "session_optimization_dummies" },
  type: "model",
  fields: [],
};

const mutations = createMutations(dummyTable, [], [], {} as any);
const call = (context: any, input: any) =>
  mutations["setSessionOptimizationSettings"](null, { input }, context, {});
const admin = { user: { id: 1, super_admin: true } };

beforeEach(() => {
  first.mockReset();
  merge.mockReset();
  insert.mockClear();
  stored = undefined;
  first.mockImplementation(async () => stored);
  licensed = true;
});

describe("setSessionOptimizationSettings", () => {
  it("rejects an unauthenticated caller", async () => {
    await expect(call({ user: null }, {})).rejects.toThrow(/Authentication/i);
    expect(insert).not.toHaveBeenCalled();
  });

  it("rejects an authenticated non-super-admin", async () => {
    await expect(call({ user: { id: 7, super_admin: false } }, { enabled: true })).rejects.toThrow(
      /super admin/i,
    );
    expect(insert).not.toHaveBeenCalled();
  });

  it("rejects an unlicensed instance and names the licence", async () => {
    licensed = false;
    await expect(call(admin, { enabled: true })).rejects.toThrow(/licence/i);
    expect(insert).not.toHaveBeenCalled();
  });

  it("saves for a licensed super admin and returns the payload", async () => {
    const result = await call(admin, { enabled: true });
    expect(result.enabled).toBe(true);
    expect(result.licensed).toBe(true);
    expect(JSON.parse((insert.mock.calls[0] as any)[0].config_value).enabled).toBe(true);
  });

  it("clamps an out-of-range cap", async () => {
    const high = await call(admin, { measures: { search_result_cap_tokens: 999999 } });
    expect(high.measures.search_result_cap_tokens).toBe(60000);
    const low = await call(admin, { measures: { search_result_cap_tokens: 1 } });
    expect(low.measures.search_result_cap_tokens).toBe(5000);
  });

  it("clamps the turns, trims the utility model and reports turnsRange", async () => {
    const result = await call(admin, {
      measures: { old_tool_outputs_turns: 99, utility_model: "  small-model " },
    });
    expect(result.measures.old_tool_outputs_turns).toBe(10);
    expect(result.measures.utility_model).toBe("small-model");
    expect(result.turnsRange).toEqual({ min: 1, max: 10, step: 1 });
  });
});
