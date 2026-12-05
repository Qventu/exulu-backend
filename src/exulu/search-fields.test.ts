import {
  assertSearchIncludeAllowed,
  includedSearchFields,
  itemFieldSelects,
  mapItemFields,
  truncateItemFields,
  SEARCH_INCLUDE_TYPES,
  ITEM_FIELD_ALIAS_PREFIX,
} from "./search-fields";
import { ExuluContext } from "./context";

const inc = { include: true };

describe("assertSearchIncludeAllowed", () => {
  it("allows the seven types", () => {
    for (const type of ["shortText", "text", "number", "decimal", "boolean", "date", "enum"]) {
      expect(() =>
        assertSearchIncludeAllowed([{ name: "f", type: type as any, search: inc }], "products"),
      ).not.toThrow();
      expect(SEARCH_INCLUDE_TYPES.has(type)).toBe(true);
    }
    expect(SEARCH_INCLUDE_TYPES.size).toBe(7);
  });

  it("throws for a hidden field, naming field and context", () => {
    expect(() =>
      assertSearchIncludeAllowed(
        [{ name: "secret", type: "text", hidden: true, search: inc }],
        "products",
      ),
    ).toThrow(/secret.*products|products.*secret/);
  });

  it.each(["file", "json", "code", "markdown", "longText", "uuid"])("throws for %s", (type) => {
    expect(() =>
      assertSearchIncludeAllowed([{ name: "blob", type: type as any, search: inc }], "products"),
    ).toThrow(/blob.*products|products.*blob/);
  });

  it("never errors for include false or empty search, whatever the type", () => {
    expect(() =>
      assertSearchIncludeAllowed(
        [
          { name: "a", type: "json", search: { include: false } },
          { name: "b", type: "file", search: {} },
          { name: "c", type: "text", hidden: true, search: { include: false } },
          { name: "d", type: "uuid" },
        ],
        "products",
      ),
    ).not.toThrow();
  });
});

describe("includedSearchFields", () => {
  it("keeps declaration order and ignores not-included fields", () => {
    const out = includedSearchFields([
      { name: "Price", type: "number", search: inc },
      { name: "skip", type: "text", search: { include: false } },
      { name: "none", type: "text", search: {} },
      { name: "plain", type: "text" },
      { name: "in stock", type: "boolean", search: inc },
    ]);
    expect(out).toEqual([
      { name: "Price", column: "price", type: "number", alias: `${ITEM_FIELD_ALIAS_PREFIX}0` },
      { name: "in stock", column: "in_stock", type: "boolean", alias: "item_field__1" },
    ]);
  });
});

describe("itemFieldSelects", () => {
  it("builds quoted fragments", () => {
    const included = includedSearchFields([
      { name: "price", type: "number", search: inc },
      { name: "order", type: "number", search: inc },
      { name: "name", type: "text", search: inc },
    ]);
    expect(itemFieldSelects(included)).toEqual([
      'items."price" as "item_field__0"',
      'items."order" as "item_field__1"',
      'items."name" as "item_field__2"',
    ]);
    expect(itemFieldSelects(included.slice(0, 1), "i")).toEqual(['i."price" as "item_field__0"']);
  });

  it("doubles quotes inside a column name", () => {
    expect(
      itemFieldSelects([{ name: 'a"b', column: 'a"b', type: "text", alias: "item_field__0" }]),
    ).toEqual(['items."a""b" as "item_field__0"']);
  });
});

describe("mapItemFields", () => {
  const included = includedSearchFields([
    { name: "price", type: "number", search: inc },
    { name: "in_stock", type: "boolean", search: inc },
    { name: "note", type: "text", search: inc },
    { name: "valid_from", type: "date", search: inc },
  ]);

  it("keeps false and 0, drops null, undefined and empty string, converts dates", () => {
    expect(
      mapItemFields(
        { item_field__0: 0, item_field__1: false, item_field__2: "", item_field__3: new Date("2026-01-02T03:04:05Z") },
        included,
      ),
    ).toEqual({ price: 0, in_stock: false, valid_from: "2026-01-02T03:04:05.000Z" });
    expect(
      mapItemFields({ item_field__0: null, item_field__1: undefined, item_field__2: "x" }, included),
    ).toEqual({ note: "x" });
  });

  it("returns undefined without included fields or when all values are empty", () => {
    expect(mapItemFields({ item_field__0: 1 }, [])).toBeUndefined();
    expect(mapItemFields({ item_field__0: null, item_field__2: "" }, included)).toBeUndefined();
  });
});

describe("truncateItemFields", () => {
  it("cuts long strings, leaves others, does not mutate", () => {
    const input = { long: "a".repeat(501), exact: "b".repeat(500), n: 5, f: false };
    const out = truncateItemFields(input)!;
    expect(out.long).toBe("a".repeat(500) + "…");
    expect(out.exact).toBe("b".repeat(500));
    expect(out.n).toBe(5);
    expect(out.f).toBe(false);
    expect(input.long).toHaveLength(501);
    expect(out).not.toBe(input);
  });
  it("honours max and undefined", () => {
    expect(truncateItemFields({ s: "abcdef" }, 3)).toEqual({ s: "abc…" });
    expect(truncateItemFields(undefined)).toBeUndefined();
  });
});

describe("ExuluContext construction", () => {
  const make = (fields: any[]) =>
    new ExuluContext({ id: "products", name: "Products", description: "d", fields, sources: [], active: true });
  it("throws for an included hidden field and accepts a valid one", () => {
    expect(() => make([{ name: "secret", type: "text", hidden: true, search: inc }])).toThrow(/secret/);
    expect(() => make([{ name: "price", type: "number", search: inc }])).not.toThrow();
    expect(() => make([{ name: "price", type: "number" }])).not.toThrow();
  });
});
