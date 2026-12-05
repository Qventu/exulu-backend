import { sanitizeName } from "@SRC/utils/sanitize-name";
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
  }
}

/** Fields flagged with `search.include`, in declaration order. */
export function includedSearchFields(fields: ExuluContextFieldDefinition[]): IncludedField[] {
  return (fields ?? [])
    .filter(isIncluded)
    .map((field, index) => ({
      name: field.name,
      column: sanitizeName(field.name),
      type: field.type,
      alias: `${ITEM_FIELD_ALIAS_PREFIX}${index}`,
    }));
}

const quoteIdent = (id: string) => `"${id.replace(/"/g, '""')}"`;

/** Raw SQL select fragments: `items."<column>" as "item_field__<n>"`. */
export function itemFieldSelects(included: IncludedField[], itemsAlias = "items"): string[] {
  return included.map((f) => `${itemsAlias}.${quoteIdent(f.column)} as ${quoteIdent(f.alias)}`);
}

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
    out[f.name] = value instanceof Date ? value.toISOString() : value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
