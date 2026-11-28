import { normalizeDecimalFields } from "./normalize-decimal-fields";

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
