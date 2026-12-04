import { normalizeDecimalFields, normalizeProcessorResult } from "./normalize-decimal-fields";
import { sanitizeName } from "@SRC/utils/sanitize-name";

const fields = [
  { name: "amount", type: "decimal" },
  { name: "qty", type: "number" },
  { name: "label", type: "text" },
];

describe("normalizeDecimalFields", () => {
  it("canonicalises a number", () => {
    const item: Record<string, any> = { amount: 0.1 };
    normalizeDecimalFields(fields, item);
    expect(item.amount).toBe("0.1");
  });

  it("canonicalises a string", () => {
    const item: Record<string, any> = { amount: "89.90" };
    normalizeDecimalFields(fields, item);
    expect(item.amount).toBe("89.9");
  });

  it("passes null and a missing key through untouched", () => {
    const withNull: Record<string, any> = { amount: null };
    normalizeDecimalFields(fields, withNull);
    expect(withNull).toEqual({ amount: null });
    const missing: Record<string, any> = { label: "x" };
    normalizeDecimalFields(fields, missing);
    expect(missing).toEqual({ label: "x" });
  });

  it("throws with the field name and reason", () => {
    expect(() => normalizeDecimalFields(fields, { amount: "1.23456" })).toThrow('Field "amount": too_many_decimals');
    expect(() => normalizeDecimalFields(fields, { amount: "abc" })).toThrow('Field "amount": not_a_number');
  });

  it("never touches non-decimal fields", () => {
    const item: Record<string, any> = { qty: "89.90", label: "abc" };
    normalizeDecimalFields(fields, item);
    expect(item).toEqual({ qty: "89.90", label: "abc" });
  });
});

describe("normalizeDecimalFields with a sanitised column key", () => {
  const spaced = [{ name: "Betrag Netto", type: "decimal" }];
  it("uses the real sanitised form", () => {
    expect(sanitizeName("Betrag Netto")).toBe("betrag_netto");
  });
  it("normalises the item keyed by the sanitised column name", () => {
    const item: Record<string, any> = { betrag_netto: "12.50" };
    normalizeDecimalFields(spaced, item);
    expect(item).toEqual({ betrag_netto: "12.5" });
  });
  it("rejects a value that would need rounding under the sanitised key", () => {
    expect(() => normalizeDecimalFields(spaced, { betrag_netto: "1.23456" })).toThrow(
      'Field "Betrag Netto": too_many_decimals',
    );
  });
  it("still normalises the raw name when that is the key", () => {
    const item: Record<string, any> = { "Betrag Netto": 0.1 };
    normalizeDecimalFields(spaced, item);
    expect(item).toEqual({ "Betrag Netto": "0.1" });
  });
});

describe("normalizeProcessorResult", () => {
  const contextFields = [
    { name: "amount", type: "decimal" },
    { name: "Betrag Netto", type: "decimal" },
    { name: "qty", type: "number" },
  ];
  it("canonicalises the decimal fields of a processor result before the write-back", () => {
    const result: Record<string, any> = { id: "i1", amount: "10.50", betrag_netto: 3, qty: 1.5, field: "x" };
    const out = normalizeProcessorResult(contextFields, result);
    expect(out).toBe(result);
    expect(result).toEqual({ id: "i1", amount: "10.5", betrag_netto: "3", qty: 1.5, field: "x" });
  });
  it.each([
    [{ id: "i1", amount: "1.23456" }, 'Field "amount": too_many_decimals'],
    [{ id: "i1", amount: "1e3" }, 'Field "amount": not_a_number'],
    [{ id: "i1", betrag_netto: "12345678901234567" }, 'Field "Betrag Netto": too_large'],
  ])("throws instead of letting Postgres round %j", (result, message) => {
    expect(() => normalizeProcessorResult(contextFields, result)).toThrow(message);
  });
  it("tolerates a context without fields", () => {
    expect(normalizeProcessorResult(undefined, { id: "i1", amount: "1.23456" })).toEqual({ id: "i1", amount: "1.23456" });
  });
});
