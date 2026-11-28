// Mock heavy/ESM modules that context.ts transitively loads BEFORE importing context.
// jest.mock calls are hoisted by babel-jest/ts-jest, so these run before the import.

const acSpy = jest.fn((_t: any, q: any) => q);
jest.mock("@SRC/graphql/utilities/access-control", () => ({
  applyAccessControl: (...a: any[]) => acSpy(...a),
}));

const limitSpy = jest.fn();
const builder: any = {
  from: () => builder,
  select: () => builder,
  where: () => builder,
  limit: (n: number) => {
    limitSpy(n);
    return builder;
  },
  then: (r: (x: any[]) => void) => r([{ id: "i1" }]),
};
const dbMock: any = { from: jest.fn(() => builder) };
jest.mock("@SRC/postgres/client", () => ({
  postgresClient: jest.fn(async () => ({ db: dbMock })),
}));

// Mock the heavy graph that context.ts imports
jest.mock("@SRC/graphql/resolvers/vector-search", () => ({
  vectorSearch: jest.fn(async () => ({ chunks: [], itemFilters: [], chunkFilters: [] })),
}));
jest.mock("@SRC/graphql/utilities/convert-context-to-table-definition", () => ({
  convertContextToTableDefinition: (ctx: any) => ({
    id: ctx.id,
    name: { singular: ctx.id + "_items", plural: ctx.id + "_items" },
    type: "items",
    RBAC: true,
    fields: [],
  }),
}));
const buildSpy = jest.fn((..._a: any[]) => Promise.resolve([{ value: "7", entity: "a" }]));
jest.mock("@SRC/graphql/resolvers/statistics", () => ({
  StatisticsArgsError: class StatisticsArgsError extends Error {},
  buildStatisticsQuery: (...a: any[]) => buildSpy(...a),
  mapStatisticsRows: (rows: any[]) => rows.map((r) => ({ group: r.entity, value: r.value })),
}));
jest.mock("@SRC/graphql/resolvers/apply-filters", () => ({
  applyFilters: (_q: any, _f: any) => builder,
  // getItems uses the grouped form (fix round 2): same stub, one callback deep.
  applyFiltersGrouped: (_q: any, _f: any) => builder,
}));
jest.mock("@SRC/exulu/storage.ts", () => ({ ExuluStorage: jest.fn() }));
jest.mock("@SRC/exulu/resolve-embedder", () => ({ resolveEmbedder: jest.fn() }));
jest.mock("@SRC/exulu/statistics", () => ({ updateStatistic: jest.fn() }));
jest.mock("@SRC/exulu/chunker", () => ({
  defaultChunker: jest.fn(),
}));
jest.mock("@EE/queues/decorator", () => ({ bullmqDecorator: jest.fn() }));
jest.mock("@SRC/exulu/entities", () => ({
  captureEntitiesBeforeReembed: jest.fn(async () => []),
  detachEntitiesForItem: jest.fn(async () => 0),
  extractAndIngestEntities: jest.fn(async () => 0),
  hydrateEntityTypes: jest.fn(async () => []),
  computeTypesSignature: jest.fn(() => "sig"),
  entitiesEnabled: jest.fn(async () => false),
  entitiesTableExists: jest.fn(async () => false),
  getEntitiesTableName: jest.fn((id: string) => `${id}_entities`),
}));
// franc is ESM-only; mock the whole chain
jest.mock("@SRC/utils/query-preprocessing", () => ({
  preprocessQuery: jest.fn((q: string) => ({ processed: q })),
}));
jest.mock("@SRC/exulu/litellm/parse-embedding-models", () => ({
  getEmbeddingModelInfo: jest.fn(() => ({ dimensionality: 768 })),
}));
jest.mock("pgvector/knex", () => ({ toSql: jest.fn((v: any) => v) }));

import { ExuluContext } from "./context";
import { StatisticsArgsError } from "@SRC/graphql/resolvers/statistics";

const ctx = new ExuluContext({
  id: "newton_memory_context",
  name: "mem",
  description: "",
  embedder: { model: "gemini-embedding-001" },
  fields: [],
  active: true,
  sources: [],
  configuration: { calculateVectors: "manual", languages: ["english"] },
} as any);

describe("ExuluContext.statistics", () => {
  beforeEach(() => buildSpy.mockClear());

  test("builds against the items table definition and maps rows", async () => {
    const rows = await ctx.statistics({ groupBy: "entity" });
    expect(rows).toEqual([{ group: "a", value: "7" }]);
    const [, tableDef, tableName, args] = buildSpy.mock.calls[0];
    expect(tableDef.name.plural).toBe("newton_memory_context_items");
    expect(tableName).toBe("newton_memory_context_items");
    expect(args).toEqual({ groupBy: "entity" });
  });

  test("passes the user to access control and folds a bare role id into it", async () => {
    const user = { id: 3, super_admin: false, role: { id: "old" } } as any;
    await ctx.statistics({}, user, "r9");
    expect(buildSpy.mock.calls[0][4]).toEqual({ ...user, role: { id: "r9" } });
    await ctx.statistics({}, user);
    expect(buildSpy.mock.calls[1][4]).toBe(user);
  });

  test("refuses a hidden field in groupBy or field and never builds the query", async () => {
    const hiddenCtx = new ExuluContext({
      id: "hidden_ctx",
      name: "h",
      description: "",
      embedder: { model: "gemini-embedding-001" },
      fields: [{ name: "Api Secret", type: "number", hidden: true }],
      active: true,
      sources: [],
      configuration: { calculateVectors: "manual", languages: ["english"] },
    } as any);
    await expect(hiddenCtx.statistics({ groupBy: "Api Secret" })).rejects.toBeInstanceOf(StatisticsArgsError);
    await expect(hiddenCtx.statistics({ mode: "sum", field: "api_secret" })).rejects.toThrow(
      'Cannot aggregate by "api_secret".',
    );
    expect(buildSpy).not.toHaveBeenCalled();
  });

  test("without a user nothing is restricted (as getItems)", async () => {
    await ctx.statistics({});
    expect(buildSpy.mock.calls[0][4]).toEqual({ super_admin: true });
  });
});
