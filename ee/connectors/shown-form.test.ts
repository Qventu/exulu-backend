import { shownForm, SHOWN_INPUTS_MAX } from "./shown-form";

const schema = {
  type: "object",
  title: "ROOT TITLE",
  description: "ROOT DESCRIPTION",
  $comment: "ROOT COMMENT",
  "x-instructions": "ROOT EXTENSION",
  properties: {
    query: { type: "string", description: "q".repeat(400), title: "QUERY TITLE", examples: ["EXAMPLE"], default: "DEFAULT", pattern: "^[a-z]+$" },
    mode: { type: "string", enum: ["fast", "full"], description: "How to search." },
    when: { type: "string", format: "date-time" },
    filter: {
      type: "object",
      description: "Filter.",
      properties: { field: { type: "string", description: "NESTED DESCRIPTION", title: "NESTED TITLE" } },
      required: ["field"],
    },
    tags: { type: "array", items: { type: "string", description: "ITEM DESCRIPTION" } },
    either: { anyOf: [{ type: "string", description: "BRANCH" }, { type: "number" }], description: "One or the other." },
    description: { type: "string", description: "A property that is itself called description." },
  },
  required: ["query", "mode"],
};

describe("shownForm", () => {
  it("cuts the description at 2000 characters and says so", () => {
    const long = shownForm({ description: "d".repeat(2500), inputSchema: { type: "object" } });
    expect(long.description).toHaveLength(2000);
    expect(long.descriptionTruncated).toBe(true);
    const short = shownForm({ description: "short", inputSchema: { type: "object" } });
    expect(short).toMatchObject({ description: "short", descriptionTruncated: false });
  });

  it("keeps the structure and drops every provider text except top-level property descriptions cut at 300", () => {
    const shown = shownForm({ description: "x", inputSchema: schema });
    const text = JSON.stringify(shown.inputSchema);
    for (const gone of ["ROOT TITLE", "ROOT DESCRIPTION", "ROOT COMMENT", "ROOT EXTENSION", "QUERY TITLE", "EXAMPLE", "DEFAULT", "NESTED DESCRIPTION", "NESTED TITLE", "ITEM DESCRIPTION", "BRANCH"]) {
      expect([gone, text.includes(gone)]).toEqual([gone, false]);
    }
    const s: any = shown.inputSchema;
    expect(s.required).toEqual(["query", "mode"]);
    expect(s.properties.mode.enum).toEqual(["fast", "full"]);
    expect(s.properties.when.format).toBe("date-time");
    expect(s.properties.query.pattern).toBe("^[a-z]+$");
    expect(s.properties.filter.required).toEqual(["field"]);
    expect(s.properties.filter.properties.field).toEqual({ type: "string" });
    expect(s.properties.tags.items).toEqual({ type: "string" });
    expect(s.properties.either.anyOf).toEqual([{ type: "string" }, { type: "number" }]);
    expect(s.properties.query.description).toBe("q".repeat(300));
    expect(s.properties.filter.description).toBe("Filter.");
    // A property named like a keyword is still a property.
    expect(s.properties.description).toEqual({ type: "string", description: "A property that is itself called description." });
  });

  it("lists the top-level inputs with the same description string the offered schema carries", () => {
    const shown = shownForm({ description: "x", inputSchema: schema });
    expect(shown.inputsTruncated).toBe(false);
    expect(shown.inputs.map((i) => [i.name, i.type, i.required])).toEqual([
      ["query", "string", true],
      ["mode", "string", true],
      ["when", "string", false],
      ["filter", "object", false],
      ["tags", "array", false],
      ["either", "any", false],
      ["description", "string", false],
    ]);
    const s: any = shown.inputSchema;
    for (const input of shown.inputs) expect(input.description).toBe(s.properties[input.name].description ?? "");
  });

  it("lists at most 40 inputs and offers no description for the ones not listed", () => {
    const properties = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`p${i}`, { type: "string", description: `text ${i}` }]));
    const shown = shownForm({ description: "x", inputSchema: { type: "object", properties } });
    expect(shown.inputsTruncated).toBe(true);
    expect(shown.inputs).toHaveLength(SHOWN_INPUTS_MAX);
    const s: any = shown.inputSchema;
    expect(Object.keys(s.properties)).toHaveLength(45);
    expect(s.properties.p39.description).toBe("text 39");
    expect(s.properties.p40).toEqual({ type: "string" });
  });

  it("does not change the definition it was given", () => {
    const copy = structuredClone(schema);
    shownForm({ description: "x", inputSchema: copy });
    expect(copy).toEqual(schema);
  });
});
