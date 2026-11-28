import Knex from "knex";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";

import { applyAccessControl } from "../utilities/access-control";
import { applyFiltersGrouped } from "./apply-filters";
import { assertAllowedField } from "./field-allow-list";
import {
  buildStatisticsQuery,
  StatisticsArgsError,
  mapStatisticsRows,
  STATISTICS_DEFAULT_LIMIT,
  STATISTICS_MAX_LIMIT,
} from "./statistics";

const knex = Knex({ client: "pg" });

const table = {
  name: { singular: "tx_item", plural: "tx_items" },
  RBAC: true,
  fields: [
    { name: "amount", type: "decimal" },
    { name: "qty", type: "number" },
    { name: "booked", type: "date" },
    { name: "entity", type: "shortText" },
    { name: "secret", type: "shortText", hidden: true },
  ],
} as unknown as ExuluTableDefinition;

const trackingTable = {
  name: { singular: "tracking", plural: "tracking" },
  RBAC: false,
  fields: [
    { name: "name", type: "shortText" },
    { name: "total", type: "number" },
  ],
} as unknown as ExuluTableDefinition;

const admin = { id: 1, super_admin: true } as any;
const restrictedUser = { id: 7, super_admin: false, role: { id: "r1" } } as any;

const sql = (args: any, name = "tx_items") =>
  buildStatisticsQuery(knex, name === "tracking" ? trackingTable : table, name, args, admin).toString();

/** Test-local copy of the resolver's query construction as it is today (index.ts). */
const legacyStatisticsSql = (args: { filters?: any[]; groupBy?: string; limit?: number }) => {
  const { filters = [], groupBy, limit = 10 } = args;
  let query: any = knex("tx_items");
  query = applyFiltersGrouped(query, filters, table);
  query = applyAccessControl(table, query, admin);
  query = query.limit(limit);
  if (groupBy) {
    assertAllowedField(table, groupBy, "group");
    query = query.select(groupBy).groupBy(groupBy);
    query = query.count("* as count");
  } else {
    query = query.count("* as count");
  }
  return query.toString() as string;
};

describe("unchanged behaviour", () => {
  const renamed = (legacy: string) => legacy.replace(/as "count"/g, 'as "value"');
  it("counts grouped, exactly as before", () => {
    expect(sql({ groupBy: "entity" })).toBe(renamed(legacyStatisticsSql({ groupBy: "entity" })));
  });
  it("counts ungrouped, exactly as before", () => {
    expect(sql({})).toBe(renamed(legacyStatisticsSql({})));
  });
  it("keeps filters and limit, exactly as before", () => {
    const args = { groupBy: "entity", filters: [{ entity: { eq: "a" } }], limit: 25 };
    expect(sql(args)).toBe(renamed(legacyStatisticsSql(args)));
  });
  it("keeps the tracking special case", () => {
    expect(sql({ groupBy: "name" }, "tracking")).toContain('sum("total") as "value"');
    expect(sql({}, "tracking")).toContain('sum("total") as "value"');
  });
  it("uses the default limit and clamps", () => {
    expect(STATISTICS_DEFAULT_LIMIT).toBe(10);
    expect(STATISTICS_MAX_LIMIT).toBe(10000);
    expect(sql({})).toContain("limit 10");
  });
  it("maps count rows to integer strings", () => {
    expect(mapStatisticsRows([{ entity: "qventu", value: "7" }], { groupBy: "entity" })).toEqual([
      { group: "qventu", value: "7" },
    ]);
    expect(mapStatisticsRows([{ value: "7" }], {})).toEqual([{ group: "total", value: "7" }]);
    expect(mapStatisticsRows([{ value: null }], {})).toEqual([{ group: "total", value: "0" }]);
    expect(mapStatisticsRows([], {})).toEqual([]);
  });
});

describe("sum and average", () => {
  it("sums a decimal by entity within a period", () => {
    const s = sql({
      mode: "sum",
      field: "amount",
      groupBy: "entity",
      filters: [{ booked: { gte: "2026-11-01", lt: "2026-12-01" } }],
      limit: 500,
    });
    expect(s).toContain(`"booked" >= '2026-11-01'`);
    expect(s).toContain(`"booked" < '2026-12-01'`);
    expect(s).toContain(`coalesce(sum("amount"), 0) as "value"`);
    expect(s).not.toContain("count(");
    expect(s).toContain(`group by "entity"`);
    expect(s).toContain(`order by "entity" asc`);
    expect(s).toContain("limit 500");
  });
  it("averages a decimal and leaves count mode unordered", () => {
    expect(sql({ mode: "average", field: "amount" })).toContain(`round(avg("amount"), 4) as "value"`);
    expect(sql({ groupBy: "entity" })).not.toContain("order by");
  });
  it("casts real columns through text so each value keeps its shortest round-trip digits", () => {
    expect(sql({ mode: "average", field: "qty" })).toContain(`round(avg(("qty"::text)::numeric), 4)`);
    expect(sql({ mode: "sum", field: "qty" })).toContain(`round(sum(("qty"::text)::numeric), 4)`);
    expect(sql({ mode: "sum", field: "qty" })).not.toContain(`"qty"::numeric`);
  });
  it("clamps the limit", () => {
    expect(sql({ mode: "sum", field: "amount", limit: 999999 })).toContain("limit 10000");
  });
  it("applies filters and access control exactly like count mode", () => {
    const filters = [{ entity: { eq: "qventu" } }];
    const where = (s: string) => s.slice(s.indexOf("where"), s.indexOf("limit"));
    const build = (args: any) =>
      buildStatisticsQuery(knex, table, "tx_items", args, restrictedUser).toString();
    const sumSql = build({ mode: "sum", field: "amount", filters });
    const avgSql = build({ mode: "average", field: "amount", filters });
    const countSql = build({ filters });
    expect(countSql).toContain(`"rights_mode" = 'public'`);
    expect(where(sumSql)).toBe(where(countSql));
    expect(where(avgSql)).toBe(where(countSql));
  });
  it.each([
    [{ mode: "sum" }, /field/i],
    [{ mode: "sum", field: "entity" }, /"entity".*number or decimal/i],
    [{ mode: "sum", field: "secret" }, /"secret"/],
    [{ mode: "sum", field: 'amount"; drop table x; --' }, /Cannot aggregate/],
    [{ mode: "count", field: "amount" }, /count.*field/i],
    [{ mode: "median", field: "amount" }, /count, sum, average/],
  ])("refuses %j", (args, message) => {
    expect(() => buildStatisticsQuery(knex, table, "tx_items", args as any, admin)).toThrow(message);
    expect(() => buildStatisticsQuery(knex, table, "tx_items", args as any, admin)).toThrow(StatisticsArgsError);
  });
  it("refuses a disallowed groupBy with a StatisticsArgsError and the same message as before", () => {
    const build = (groupBy: string) => () => buildStatisticsQuery(knex, table, "tx_items", { groupBy }, admin);
    expect(build("secret")).toThrow('Cannot group by "secret".');
    expect(build("secret")).toThrow(StatisticsArgsError);
    expect(build("nope")).toThrow(StatisticsArgsError);
    expect(build("nope")).toThrow('Cannot group by "nope".');
  });
  it("names the error class", () => {
    expect(new StatisticsArgsError("x").name).toBe("StatisticsArgsError");
    expect(new StatisticsArgsError("x")).toBeInstanceOf(Error);
  });
  it("refuses sum on the tracking table", () => {
    expect(() =>
      buildStatisticsQuery(knex, trackingTable, "tracking", { mode: "sum", field: "total" }, admin),
    ).toThrow(/tracking/);
    expect(() =>
      buildStatisticsQuery(knex, trackingTable, "tracking", { mode: "sum", field: "total" }, admin),
    ).toThrow(StatisticsArgsError);
  });
  it("handles limits", () => {
    expect(sql({ limit: -5 })).toContain("limit 0");
    expect(sql({ limit: undefined })).toContain("limit 10");
    expect(sql({ limit: null })).toContain("limit 10");
    expect(sql({ limit: 7.9 })).toContain("limit 7");
    expect(() => sql({ limit: NaN })).toThrow(StatisticsArgsError);
    expect(() => sql({ limit: Infinity })).toThrow(StatisticsArgsError);
  });
  it("canonicalises results at four decimals", () => {
    const a = { mode: "average", field: "amount" } as const;
    expect(mapStatisticsRows([{ value: "1.6667" }], a)[0].value).toBe("1.6667");
    expect(mapStatisticsRows([{ value: "1.5000" }], a)[0].value).toBe("1.5");
  });
  it("labels groups like the GraphQL String scalar did", () => {
    const g = (v: unknown) => mapStatisticsRows([{ createdAt: v, value: "1" }], { groupBy: "createdAt" })[0].group;
    expect(g(new Date(1700000000000))).toBe("1700000000000");
    expect(g(true)).toBe("true");
    expect(g(5)).toBe("5");
    expect(g(null)).toBe("");
  });
  it("maps rows, including the empty result", () => {
    expect(mapStatisticsRows([{ value: "0" }], { mode: "sum", field: "amount" })).toEqual([
      { group: "total", value: "0" },
    ]);
    expect(mapStatisticsRows([{ value: null }], { mode: "sum", field: "amount" })).toEqual([
      { group: "total", value: "0" },
    ]);
    expect(mapStatisticsRows([{ value: null }], { mode: "average", field: "amount" })).toEqual([
      { group: "total", value: null },
    ]);
    expect(
      mapStatisticsRows([{ entity: "qventu", value: "1234.5000" }], {
        mode: "sum",
        field: "amount",
        groupBy: "entity",
      }),
    ).toEqual([{ group: "qventu", value: "1234.5" }]);
    expect(mapStatisticsRows([{ value: "10.0000" }], { mode: "sum", field: "amount" })[0].value).toBe("10");
    expect(mapStatisticsRows([{ value: "0.0000" }], { mode: "sum", field: "amount" })[0].value).toBe("0");
    expect(mapStatisticsRows([{ value: "-0.2500" }], { mode: "average", field: "amount" })[0].value).toBe("-0.25");
  });
  it("gives a null group a stable label", () => {
    expect(
      mapStatisticsRows([{ entity: null, value: "5" }], { mode: "sum", field: "amount", groupBy: "entity" })[0].group,
    ).toBe("");
  });
});
