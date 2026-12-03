import Knex from "knex";
import { printSchema } from "graphql";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import { createQueries } from "./index";
import { createSDL } from "../schemas/index";

const knex = Knex({ client: "pg" });

const table = {
  type: "items",
  id: "tx",
  name: { singular: "tx_item", plural: "tx_items" },
  RBAC: true,
  fields: [
    { name: "amount", type: "decimal" },
    { name: "entity", type: "shortText" },
    { name: "secret", type: "shortText", hidden: true },
  ],
} as unknown as ExuluTableDefinition;

/** A db stub: real Knex query building, but awaiting resolves to the fixture rows and records the SQL. */
const stubDb = (rows: any[]) => {
  const captured: { sql: string[] } = { sql: [] };
  const db: any = (name: string) => {
    const qb: any = knex(name);
    qb.then = (resolve: any, reject: any) => {
      captured.sql.push(qb.toString());
      return Promise.resolve(rows).then(resolve, reject);
    };
    return qb;
  };
  db.raw = knex.raw.bind(knex);
  return { db, captured };
};

const restrictedUser = { id: 7, super_admin: false, role: { id: "r1" } } as any;
const admin = { id: 1, super_admin: true } as any;

const run = (rows: any[], args: any, user = admin) => {
  const { db, captured } = stubDb(rows);
  const resolvers: any = createQueries(table, [], []);
  return {
    captured,
    result: resolvers.tx_itemsStatistics({}, args, { db, user }),
  };
};

describe("tx_itemsStatistics resolver", () => {
  test("old-style call returns the same numbers in the renamed field", async () => {
    const { result } = run([{ entity: "qventu", value: "7" }], { groupBy: "entity" });
    expect(await result).toEqual([{ group: "qventu", value: "7" }]);
  });

  test("count without groupBy is labelled total", async () => {
    const { result } = run([{ value: "3" }], {});
    expect(await result).toEqual([{ group: "total", value: "3" }]);
  });

  test("sum mode maps value", async () => {
    const { result, captured } = run([{ amount: "0.00", value: "0.00" }], {
      mode: "sum",
      field: "amount",
    });
    expect(await result).toEqual([{ group: "total", value: "0" }]);
    expect(captured.sql[0]).toContain("sum(");
  });

  test("the query carries the access-control predicate for the calling user", async () => {
    const restricted = run([], {}, restrictedUser);
    const unrestricted = run([], {}, admin);
    await restricted.result;
    await unrestricted.result;
    expect(restricted.captured.sql[0]).toContain("rights_mode");
    expect(unrestricted.captured.sql[0]).not.toContain("rights_mode");
  });

  test("filters are applied in sum mode", async () => {
    const { result, captured } = run([], {
      mode: "sum",
      field: "amount",
      filters: [{ entity: { eq: "a" } }],
    });
    await result;
    expect(captured.sql[0]).toContain(`"entity" = 'a'`);
  });

  test("bad arguments reject with the builder's message", async () => {
    const { result } = run([], { mode: "sum", field: "secret" });
    await expect(result).rejects.toThrow(/"secret"/);
  });
});

describe("createSDL statistics", () => {
  // createSDL returns an executable schema and references a few fixed tables
  // (transcription_job), so a minimal stub of that table accompanies ours.
  const transcriptionJob = {
    type: "jobs",
    name: { singular: "transcription_job", plural: "transcription_jobs" },
    RBAC: false,
    fields: [{ name: "name", type: "text" }],
  } as unknown as ExuluTableDefinition;
  const schema = createSDL([table, transcriptionJob], [], [], {} as any, []);
  const sdl = printSchema(schema);

  test("the per-table query carries mode and field", () => {
    expect(sdl).toContain("mode: StatisticsMode = count");
    expect(sdl).toContain("field: String");
    expect(sdl).toMatch(/enum StatisticsMode \{\s*count\s*sum\s*average\s*\}/);
  });

  test("StatisticsResult has exactly group and value", () => {
    expect(sdl).toMatch(/type StatisticsResult \{\s*group: String!\s*value: String\s*\}/);
  });
});
