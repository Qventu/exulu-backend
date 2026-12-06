import {
  assertSearchIncludeAllowed,
  includedSearchFields,
  itemFieldSelects,
  mapItemFields,
  truncateItemFields,
  withTruncatedItemFields,
  SEARCH_INCLUDE_TYPES,
  ITEM_FIELD_ALIAS_PREFIX,
} from "./search-fields";
import { ExuluContext } from "./context";
import Knex from "knex";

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

  it.each(["in stock?", "a.b", "back\\slash"])(
    "throws for an included field named %s, naming field and context",
    (name) => {
      expect(() =>
        assertSearchIncludeAllowed([{ name, type: "text", search: inc }], "products"),
      ).toThrow(/products[\s\S]*cannot be set to search\.include/);
      // The same name without the flag stays allowed.
      expect(() => assertSearchIncludeAllowed([{ name, type: "text" }], "products")).not.toThrow();
    },
  );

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

describe("includedSearchFields — defence in depth", () => {
  it("skips a hidden field and a field of a type that may not be included, even when flagged", () => {
    // The constructor refuses these; a fields array mutated after construction must
    // still never expose them.
    const out = includedSearchFields([
      { name: "secret", type: "text", hidden: true, search: inc },
      { name: "blob", type: "json", search: inc },
      { name: "file", type: "file", search: inc },
      { name: "price", type: "number", search: inc },
    ] as any);
    expect(out).toEqual([{ name: "price", column: "price", type: "number", alias: "item_field__0" }]);
  });
});

describe("itemFieldSelects", () => {
  const knex = Knex({ client: "pg" });
  const compile = (included: ReturnType<typeof includedSearchFields>, itemsAlias?: string) =>
    itemFieldSelects(included, itemsAlias).map((s) => knex.raw(s.sql, s.bindings).toSQL().toNative().sql);

  it("returns identifier-bound fragments per field", () => {
    const included = includedSearchFields([{ name: "price", type: "number", search: inc }]);
    expect(itemFieldSelects(included)).toEqual([
      { sql: "??.?? as ??", bindings: ["items", "price", "item_field__0"] },
    ]);
    expect(itemFieldSelects(included, "i")[0]!.bindings[0]).toBe("i");
    expect(itemFieldSelects([])).toEqual([]);
  });

  it("compiles reserved words and a question mark to quoted identifiers with no placeholder", () => {
    const included = includedSearchFields([
      { name: "in stock?", type: "boolean", search: inc },
      { name: "order", type: "number", search: inc },
      { name: "name", type: "text", search: inc },
    ]);
    expect(included.map((f) => f.column)).toEqual(["in_stock?", "order", "name"]);
    expect(compile(included)).toEqual([
      '"items"."in_stock?" as "item_field__0"',
      '"items"."order" as "item_field__1"',
      '"items"."name" as "item_field__2"',
    ]);
  });

  it("doubles quotes inside a column name", () => {
    expect(compile([{ name: 'a"b', column: 'a"b', type: "text", alias: "item_field__0" }])).toEqual([
      '"items"."a""b" as "item_field__0"',
    ]);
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

  it("returns a decimal in its canonical form, keeps zero, passes an unparsable value through", () => {
    const decimals = includedSearchFields([
      { name: "price", type: "decimal", search: inc },
      { name: "discount", type: "decimal", search: inc },
      { name: "weird", type: "decimal", search: inc },
      { name: "code", type: "text", search: inc },
    ]);
    expect(
      mapItemFields(
        { item_field__0: "12.5000", item_field__1: "0.0000", item_field__2: "n/a", item_field__3: "12.5000" },
        decimals,
      ),
    ).toEqual({ price: "12.5", discount: "0", weird: "n/a", code: "12.5000" });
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

describe("withTruncatedItemFields", () => {
  it("cuts the chunk's item_fields into a new object and returns a chunk without them as is", () => {
    const chunk = { chunk_id: "c1", item_fields: { note: "a".repeat(501), price: "12.5" } };
    const out = withTruncatedItemFields(chunk);
    expect(out).toEqual({ chunk_id: "c1", item_fields: { note: "a".repeat(500) + "…", price: "12.5" } });
    expect(chunk.item_fields.note).toHaveLength(501);
    const plain = { chunk_id: "c2" };
    expect(withTruncatedItemFields(plain)).toBe(plain);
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
