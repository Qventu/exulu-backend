import { parseDecimal } from "@SRC/utils/decimal";
import { sanitizeName } from "@SRC/utils/sanitize-name";

/**
 * Canonicalises every decimal field present in `item` in place; throws on a value that would need rounding.
 * An item may be keyed by the field's own name or by its sanitised column name ("Betrag Netto" →
 * "betrag_netto"); whichever key is present is normalised.
 */
export const normalizeDecimalFields = (
  fields: { name: string; type: string }[],
  item: Record<string, any>,
): void => {
  for (const field of fields) {
    if (field.type !== "decimal") continue;
    const keys = [...new Set([field.name, sanitizeName(field.name)])];
    for (const key of keys) {
      const value = item[key];
      if (value === null || value === undefined) continue;
      const parsed = parseDecimal(value);
      if (!parsed.ok) {
        throw new Error(`Field "${field.name}": ${parsed.reason}`);
      }
      item[key] = parsed.value;
    }
  }
};

/**
 * Normalises a processor's result before it is written back to the items table, so a value that
 * Postgres would silently round or accept ("1.23456", "1e3") is refused instead. Returns the same
 * object, normalised in place.
 */
export const normalizeProcessorResult = <T extends Record<string, any>>(
  fields: { name: string; type: string }[] | undefined,
  processorResult: T,
): T => {
  normalizeDecimalFields(fields ?? [], processorResult);
  return processorResult;
};
