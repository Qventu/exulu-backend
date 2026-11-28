import { decimalColumnWarning } from "./decimal-column-warning";

describe("decimalColumnWarning", () => {
  it("warns for a decimal field over a real column, naming table, column, type and the statement", () => {
    const warning = decimalColumnWarning("decimal", "real", "invoices_items", "betrag_netto");
    expect(warning).not.toBeNull();
    expect(warning).toContain("invoices_items");
    expect(warning).toContain("betrag_netto");
    expect(warning).toContain("real");
    expect(warning).toContain(`ALTER TABLE "invoices_items" ALTER COLUMN "betrag_netto" TYPE numeric(20,4);`);
  });
  it.each(["double precision", "text", "integer"])("warns for a decimal field over a %s column", (dataType) => {
    expect(decimalColumnWarning("decimal", dataType, "t", "c")).toContain(dataType);
  });
  it("is silent when the column is already numeric", () => {
    expect(decimalColumnWarning("decimal", "numeric", "t", "c")).toBeNull();
  });
  it("is silent for every field that is not declared decimal", () => {
    expect(decimalColumnWarning("number", "real", "t", "c")).toBeNull();
    expect(decimalColumnWarning("text", "text", "t", "c")).toBeNull();
  });
  it("is silent when the data type is unknown", () => {
    expect(decimalColumnWarning("decimal", undefined, "t", "c")).toBeNull();
  });
});
