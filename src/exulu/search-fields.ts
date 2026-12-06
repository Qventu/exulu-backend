import { sanitizeName } from "@SRC/utils/sanitize-name";
import { parseDecimal } from "@SRC/utils/decimal";
import type { ExuluContextFieldDefinition } from "./context";

/** Field types whose value may be returned with search results (`search.include`). */
export const SEARCH_INCLUDE_TYPES: ReadonlySet<string> = new Set([
  "shortText",
  "text",
  "number",
  "decimal",
  "boolean",
  "date",
  "enum",
]);

export const ITEM_FIELD_ALIAS_PREFIX = "item_field__";

export type IncludedField = { name: string; column: string; type: string; alias: string };

const isIncluded = (field: ExuluContextFieldDefinition): boolean => field?.search?.include === true;

/** Throws when a field flagged with `search.include` is hidden or of a type that is not allowed. */
export function assertSearchIncludeAllowed(
  fields: ExuluContextFieldDefinition[],
  contextId: string,
): void {
  for (const field of fields ?? []) {
    if (!isIncluded(field)) continue;
    if (field.hidden === true) {
      throw new Error(
        `Context "${contextId}": field "${field.name}" is hidden and cannot be set to search.include.`,
      );
    }
    if (!SEARCH_INCLUDE_TYPES.has(field.type)) {
      throw new Error(
        `Context "${contextId}": field "${field.name}" has type "${field.type}", which cannot be set to search.include. Allowed types: ${[...SEARCH_INCLUDE_TYPES].join(", ")}.`,
      );
    }
    // The query builder turns "?" into a placeholder (also when the table is created, so the
    // column is not stored under this name), reads "." as a table qualifier and a backslash as an
    // escape. A select on such a column cannot work, so refuse it here instead of at query time.
    if (/[?.\\]/.test(sanitizeName(field.name))) {
      throw new Error(
        `Context "${contextId}": field "${field.name}" cannot be set to search.include: its column name contains "?", "." or "\\".`,
      );
    }
  }
}

/**
 * Fields flagged with `search.include`, in declaration order. A hidden field or a field of a
 * type outside SEARCH_INCLUDE_TYPES is skipped even when flagged: the constructor refuses
 * them, and a fields array changed after construction must still never expose them.
 */
export function includedSearchFields(fields: ExuluContextFieldDefinition[]): IncludedField[] {
  return (fields ?? [])
    .filter((field) => isIncluded(field) && field.hidden !== true && SEARCH_INCLUDE_TYPES.has(field.type))
    .map((field, index) => ({
      name: field.name,
      column: sanitizeName(field.name),
      type: field.type,
      alias: `${ITEM_FIELD_ALIAS_PREFIX}${index}`,
    }));
}

export type ItemFieldSelect = { sql: string; bindings: string[] };

/**
 * One select per included field, `items.<column> as item_field__<n>`, as identifier
 * bindings for `db.raw(sql, bindings)`: knex quotes each identifier. A `?` in a column name
 * is escaped, because knex turns every unescaped `?` of the final statement into a
 * positional parameter, quoted identifiers included.
 */
export function itemFieldSelects(included: IncludedField[], itemsAlias = "items"): ItemFieldSelect[] {
  return included.map((f) => ({
    sql: "??.?? as ??",
    bindings: [itemsAlias, f.column.replace(/\?/g, "\\?"), f.alias],
  }));
}

// Postgres returns numeric(20,4) zero-padded ("12.5000"); item tools and the API return the
// canonical decimal string. A value that does not parse is passed through unchanged.
const canonicalDecimal = (value: unknown): unknown => {
  const parsed = parseDecimal(value);
  return parsed.ok ? parsed.value : value;
};

/** Maps the aliased columns of a result row to `{ [field name]: value }`. */
export function mapItemFields(
  row: Record<string, unknown>,
  included: IncludedField[],
): Record<string, unknown> | undefined {
  if (!included?.length) return undefined;
  const out: Record<string, unknown> = {};
  for (const f of included) {
    const value = row[f.alias];
    if (value === null || value === undefined || value === "") continue;
    out[f.name] = value instanceof Date ? value.toISOString() : f.type === "decimal" ? canonicalDecimal(value) : value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The chunk with its `item_fields` cut by `truncateItemFields`; the same object when it has
 * none, so output without item fields is unchanged.
 */
export function withTruncatedItemFields<T extends { item_fields?: Record<string, unknown> }>(chunk: T): T {
  return chunk?.item_fields ? { ...chunk, item_fields: truncateItemFields(chunk.item_fields) } : chunk;
}

/** Cuts long string values to `max` characters plus an ellipsis. Returns a new object. */
export function truncateItemFields(
  itemFields: Record<string, unknown> | undefined,
  max = 500,
): Record<string, unknown> | undefined {
  if (!itemFields) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(itemFields)) {
    out[key] = typeof value === "string" && value.length > max ? `${value.slice(0, max)}…` : value;
  }
  return out;
}
