import type { Knex } from "knex";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";

import { applyAccessControl } from "../utilities/access-control";
import { applyFiltersGrouped } from "./apply-filters";
import { assertAllowedField } from "./field-allow-list";
import { DECIMAL_SCALE } from "../../utils/decimal";

export type StatisticsMode = "count" | "sum" | "average";
export type StatisticsArgs = {
  filters?: any[];
  groupBy?: string;
  limit?: number; // default 10 (unchanged), clamped to 10000
  mode?: StatisticsMode; // default "count"
  field?: string; // required for sum and average
};
export type StatisticsRow = {
  group: string; // groupBy value; "total" when no groupBy (unchanged)
  value: string | null; // count as an integer string, or the exact sum or average as a decimal string; null only for an average over zero rows
};

export class StatisticsArgsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatisticsArgsError";
  }
}

const assertAllowedStatisticsField = (
  table: ExuluTableDefinition,
  fieldName: string,
  label: "group" | "aggregate",
): void => {
  try {
    assertAllowedField(table, fieldName, label);
  } catch (error) {
    throw new StatisticsArgsError(error instanceof Error ? error.message : String(error));
  }
};

export const STATISTICS_DEFAULT_LIMIT = 10;
export const STATISTICS_MAX_LIMIT = 10000;

const MODES: StatisticsMode[] = ["count", "sum", "average"];

const resolveLimit = (limit: number | undefined | null): number => {
  if (limit === undefined || limit === null) return STATISTICS_DEFAULT_LIMIT;
  if (!Number.isFinite(limit)) {
    throw new StatisticsArgsError(`Invalid limit ${JSON.stringify(limit)}; must be a finite number.`);
  }
  return Math.min(Math.max(Math.floor(limit), 0), STATISTICS_MAX_LIMIT);
};

export function buildStatisticsQuery(
  db: Knex,
  table: ExuluTableDefinition,
  tableNamePlural: string,
  args: StatisticsArgs,
  user: any,
): Knex.QueryBuilder {
  const { filters = [], groupBy } = args;
  const mode = args.mode ?? "count";

  if (!MODES.includes(mode)) {
    throw new StatisticsArgsError(
      `Unknown statistics mode ${JSON.stringify(mode)}; allowed modes are count, sum, average.`,
    );
  }
  if (mode === "count" && args.field !== undefined && args.field !== null) {
    throw new StatisticsArgsError(
      `Mode "count" does not take a field (got ${JSON.stringify(args.field)}); use mode sum or average to aggregate a field.`,
    );
  }

  let field: string | undefined;
  let castReal = false;
  if (mode !== "count") {
    if (tableNamePlural === "tracking") {
      throw new StatisticsArgsError(
        `Mode "${mode}" is not available on the tracking table; its count mode already returns a sum.`,
      );
    }
    if (!args.field) {
      throw new StatisticsArgsError(`Mode "${mode}" requires a field of type number or decimal.`);
    }
    assertAllowedStatisticsField(table, args.field, "aggregate");
    const type = table.fields.find((f) => f.name === args.field)?.type;
    if (type !== "number" && type !== "decimal") {
      throw new StatisticsArgsError(
        `Cannot ${mode} field "${args.field}" of type ${type ?? "unknown"}; it must be number or decimal.`,
      );
    }
    field = args.field;
    castReal = type === "number";
  }

  const limit = resolveLimit(args.limit);

  let query = db(tableNamePlural);
  query = applyFiltersGrouped(query, filters, table);
  query = applyAccessControl(table, query, user);
  query = query.limit(limit);

  if (groupBy) {
    assertAllowedStatisticsField(table, groupBy, "group");
    query = query.select(groupBy).groupBy(groupBy);
  }

  if (mode === "count") {
    // if table is tracking, then instead of counting we sum the total column
    if (tableNamePlural === "tracking") {
      query = query.sum("total as value");
    } else {
      query = query.count("* as value");
    }
    return query;
  }

  if (field === undefined) {
    throw new StatisticsArgsError(`Mode "${mode}" requires a field of type number or decimal.`);
  }
  // A real cast straight to numeric keeps only 6 significant digits per value (12345.67 becomes
  // 12345.7); through text it keeps the shortest round-trip form (12345.67).
  const column = castReal ? "(??::text)::numeric" : "??";
  if (mode === "sum") {
    // decimal columns are already exact at DECIMAL_SCALE; real columns are rounded to it
    query = query.select(
      db.raw(
        castReal
          ? `coalesce(round(sum(${column}), ${DECIMAL_SCALE}), 0) as ??`
          : `coalesce(sum(${column}), 0) as ??`,
        [field, "value"],
      ),
    );
  } else {
    query = query.select(db.raw(`round(avg(${column}), ${DECIMAL_SCALE}) as ??`, [field, "value"]));
  }
  if (groupBy) {
    query = query.orderBy(groupBy, "asc");
  }
  return query;
}

/** Canonical decimal string: no trailing fractional zeros, no exponent. */
const canonical = (raw: unknown): string => {
  const text = String(raw);
  if (!text.includes(".")) return text;
  const trimmed = text.replace(/0+$/, "").replace(/\.$/, "");
  return trimmed === "-0" ? "0" : trimmed;
};

export function mapStatisticsRows(rows: any[], args: StatisticsArgs): StatisticsRow[] {
  const mode = args.mode ?? "count";
  return rows.map((row) => {
    const raw = row.value;
    const value =
      raw === null || raw === undefined ? (mode === "average" ? null : "0") : canonical(raw);
    const groupValue = args.groupBy ? row[args.groupBy] : "total";
    // A Date group keeps its epoch-milliseconds label, as the GraphQL String scalar produced before.
    const group =
      groupValue === null || groupValue === undefined
        ? ""
        : groupValue instanceof Date
          ? String(groupValue.getTime())
          : String(groupValue);
    return { group, value };
  });
}
