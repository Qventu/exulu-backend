import { parseDecimal } from "@SRC/utils/decimal";

/** Canonicalises every decimal field present in `item` in place; throws on a value that would need rounding. */
export const normalizeDecimalFields = (
  fields: { name: string; type: string }[],
  item: Record<string, any>,
): void => {
  for (const field of fields) {
    if (field.type !== "decimal") continue;
    const value = item[field.name];
    if (value === null || value === undefined) continue;
    const parsed = parseDecimal(value);
    if (!parsed.ok) {
      throw new Error(`Field "${field.name}": ${parsed.reason}`);
    }
    item[field.name] = parsed.value;
  }
};
