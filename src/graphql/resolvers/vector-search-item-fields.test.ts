import Knex from "knex";

// vectorSearch's collaborators that would reach a database or a provider.
jest.mock("@SRC/exulu/statistics", () => ({ updateStatistic: jest.fn(async () => {}) }));
jest.mock("@SRC/exulu/resolve-embedder", () => ({
  resolveEmbedder: jest.fn(async () => {
    throw new Error("embedder must not be called: the tests pass queryEmbedding");
  }),
}));
jest.mock("@SRC/exulu/entities", () => ({
  entitiesEnabled: jest.fn(async () => false),
  applyEntityFilter: jest.fn(),
  buildEntityInsights: jest.fn(),
  extractEntitiesForItem: jest.fn(),
  getEntitiesForChunks: jest.fn(),
  getSharedEntityCounts: jest.fn(),
  hydrateEntityTypes: jest.fn(),
  resolveEntityFilter: jest.fn(),
  resolveQueryEntities: jest.fn(),
}));

import { vectorSearch } from "./vector-search";

// SQL-builder only (no connection): every awaited builder is compiled with
// toQuery(), recorded, and answered by `respond` instead of reaching Postgres.
const knex = Knex({ client: "pg" });

type Respond = (sql: string) => unknown;

function fakeDb(respond: Respond) {
  const statements: string[] = [];
  const patch = (builder: any) => {
    builder.then = (resolve: any, reject: any) => {
      const sql = builder.toQuery();
      statements.push(sql);
      return Promise.resolve(respond(sql)).then(resolve, reject);
    };
    return builder;
  };
  const db: any = (table: string) => patch(knex(table));
  db.raw = knex.raw.bind(knex);
  db.with = (...args: any[]) => patch((knex as any).with(...args));
  return { db, statements };
}

const PRICE = { name: "price", type: "number", search: { include: true } };
const IN_STOCK = { name: "in_stock", type: "boolean", search: { include: true } };
const RELEASED = { name: "Released On", type: "date", search: { include: true } };
const DESCRIPTION = { name: "description", type: "text" };

const context = (fields: any[]) =>
  ({
    id: "products",
    name: "Products",
    fields,
    embedder: { model: "test-embedder" },
    configuration: {},
  }) as any;

const hitRow = (extra: Record<string, unknown> = {}) => ({
  chunk_id: "c2",
  source: "item-1",
  content: "chunk two",
  chunk_index: 2,
  metadata: { page: 1 },
  chunk_created_at: "cc",
  chunk_updated_at: "cu",
  item_id: "item-1",
  item_name: "Widget",
  item_external_id: "W-1",
  item_updated_at: "iu",
  item_created_at: "ic",
  cosine_distance: 0.9,
  fts_rank: 0.5,
  hybrid_score: 0.03,
  ...extra,
});

const methods = ["tsvector", "cosineDistance", "hybridSearch"] as const;

async function run(
  method: (typeof methods)[number],
  fields: any[],
  {
    rows = [] as Record<string, unknown>[],
    neighbours = [] as Record<string, unknown>[],
    expand,
  }: { rows?: Record<string, unknown>[]; neighbours?: Record<string, unknown>[]; expand?: any } = {},
) {
  const { db, statements } = fakeDb((sql) => {
    if (sql.startsWith("select 1 ")) return undefined; // hybrid strict-match probe (.first())
    if (sql.startsWith('select "id", "source", "chunk_index"')) return neighbours; // expansion
    return rows;
  });
  const result = await vectorSearch({
    limit: 10,
    page: 1,
    itemFilters: [],
    chunkFilters: [],
    sort: undefined,
    context: context(fields),
    db,
    query: "red widget",
    method,
    user: { id: 1, super_admin: true } as any,
    trigger: "api" as any,
    expand,
    queryEmbedding: [0.5, 0.25],
  });
  // The main search statement: the one that reads from the chunks table joined to items.
  const searchSql = statements.filter((s) => !s.startsWith("select 1 ") && !s.startsWith('select "id", "source"'));
  return { result, statements, searchSql };
}

describe("vectorSearch — included item fields in the select lists", () => {
  it.each(methods)("%s: selects each included column under its alias", async (method) => {
    const { searchSql } = await run(method, [PRICE, DESCRIPTION, IN_STOCK, RELEASED]);
    expect(searchSql).toHaveLength(1);
    const sql = searchSql[0]!;
    expect(sql).toContain('items."price" as "item_field__0"');
    expect(sql).toContain('items."in_stock" as "item_field__1"');
    expect(sql).toContain('items."released_on" as "item_field__2"');
    expect(sql).not.toContain('items."description"');
    expect(sql.match(/item_field__/g)).toHaveLength(3);
  });

  it("hybridSearch: the CTEs stay chunk-only; the columns sit in the final select", async () => {
    const { searchSql } = await run("hybridSearch", [PRICE]);
    const sql = searchSql[0]!;
    const finalSelect = sql.slice(sql.lastIndexOf(") select ") + 2, sql.indexOf(' from "full_text" as "ft"'));
    expect(finalSelect).toContain('items."price" as "item_field__0"');
    const ctes = sql.slice(0, sql.lastIndexOf(") select "));
    expect(ctes).not.toContain("item_field__");
  });

  it.each(methods)("%s: no included field, no item_field select", async (method) => {
    const { searchSql } = await run(method, [{ ...PRICE, search: undefined }, DESCRIPTION]);
    expect(searchSql[0]).not.toContain("item_field__");
  });

  it.each(methods)("%s: the SQL without included fields does not depend on non-included fields", async (method) => {
    const plain = await run(method, []);
    const withFields = await run(method, [DESCRIPTION, { ...PRICE, search: { include: false } }]);
    expect(withFields.statements).toEqual(plain.statements);
  });
});

describe("vectorSearch — item_fields on the result", () => {
  it.each(methods)("%s: maps aliased columns to field names (false and 0 kept, null dropped)", async (method) => {
    const released = new Date("2026-01-02T03:04:05.000Z");
    const { result } = await run(method, [PRICE, IN_STOCK, RELEASED, { ...DESCRIPTION, search: { include: true } }], {
      rows: [hitRow({ item_field__0: 0, item_field__1: false, item_field__2: released, item_field__3: null })],
    });
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0]!.item_fields).toEqual({
      price: 0,
      in_stock: false,
      "Released On": "2026-01-02T03:04:05.000Z",
    });
  });

  it.each(methods)("%s: without included fields the result has no item_fields key", async (method) => {
    const { result } = await run(method, [DESCRIPTION], { rows: [hitRow({ item_field__0: 12 })] });
    expect("item_fields" in result.chunks[0]!).toBe(false);
  });

  it("all included values empty: no item_fields key", async () => {
    const { result } = await run("cosineDistance", [PRICE], { rows: [hitRow({ item_field__0: null })] });
    expect("item_fields" in result.chunks[0]!).toBe(false);
  });

  it("existing keys are unchanged by the feature", async () => {
    const plain = await run("hybridSearch", [], { rows: [hitRow()] });
    const included = await run("hybridSearch", [PRICE], { rows: [hitRow({ item_field__0: 12.5 })] });
    const { item_fields, ...rest } = included.result.chunks[0]!;
    expect(item_fields).toEqual({ price: 12.5 });
    expect(rest).toEqual(plain.result.chunks[0]);
    expect(plain.result.chunks[0]).toEqual({
      chunk_content: "chunk two",
      chunk_index: 2,
      chunk_id: "c2",
      chunk_source: "item-1",
      chunk_metadata: { page: 1 },
      chunk_created_at: "cc",
      chunk_updated_at: "cu",
      item_updated_at: "iu",
      item_created_at: "ic",
      item_id: "item-1",
      item_external_id: "W-1",
      item_name: "Widget",
      context: { name: expect.any(String), id: "products" },
      chunk_cosine_distance: 0.9,
      chunk_fts_rank: 0.5,
      chunk_hybrid_score: 3,
    });
  });

  it("expanded neighbours carry the item_fields of the hit they expand", async () => {
    const { result } = await run("cosineDistance", [PRICE], {
      rows: [hitRow({ item_field__0: 12.5 })],
      neighbours: [
        { id: "c1", source: "item-1", chunk_index: 1, content: "chunk one", metadata: {}, createdAt: "c", updatedAt: "u" },
      ],
      expand: { before: 1 },
    });
    expect(result.chunks.map((c) => [c.chunk_id, c.item_fields])).toEqual([
      ["c1", { price: 12.5 }],
      ["c2", { price: 12.5 }],
    ]);
  });
});
