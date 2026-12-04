import { createContextWriteTools, collectKbWriteTools, createKbEditorPickerTool } from "./context-write-tools";
import { checkItemWriteAccess } from "@SRC/utils/check-item-write-access";
import { KB_EDITOR_TOOL_ID } from "./kb-editor-config";
import { z } from "zod";

jest.mock("@SRC/utils/check-item-write-access", () => ({
  checkItemWriteAccess: jest.fn(),
}));

const writeGate = checkItemWriteAccess as jest.Mock;

const BASE_FIELDS = [
  { name: "price", type: "number", required: true },
  { name: "category", type: "enum", enumValues: ["Hardware", "Software"] },
  { name: "specs", type: "json" },
  { name: "released_at", type: "date" },
  { name: "manual", type: "file" },
  { name: "legacy_ref", type: "uuid" },
  { name: "score", type: "number", calculated: true },
  { name: "audit_note", type: "text", editable: false },
];

const makeContext = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "products",
    name: "Products",
    description: "Product catalog",
    fields: BASE_FIELDS,
    createItem: jest.fn(async () => ({ item: { id: "new-1" }, job: undefined })),
    updateItem: jest.fn(async () => ({ item: { id: "item-1" }, job: undefined })),
    getItem: jest.fn(),
    ...overrides,
  }) as any;

const exuluConfig = {} as any;
const user = { id: 7, role: { id: "role-1" } } as any;

const shapeKeys = (tool: any): string[] => Object.keys((tool.inputSchema as z.ZodObject<any>).shape);

describe("createContextWriteTools", () => {
  beforeEach(() => jest.clearAllMocks());

  it("returns one tool per granted permission with rule-conform ids", () => {
    const both = createContextWriteTools(makeContext(), { create: true, update: true }, false);
    expect(both.map((t) => t.id)).toEqual(["create_products_item", "update_products_item"]);
    const createOnly = createContextWriteTools(makeContext(), { create: true, update: false }, false);
    expect(createOnly.map((t) => t.id)).toEqual(["create_products_item"]);
    const none = createContextWriteTools(makeContext(), { create: false, update: false }, false);
    expect(none).toEqual([]);
  });

  it("caps the context-id segment of tool ids at 68 chars", () => {
    const longId = "a".repeat(80);
    const [tool] = createContextWriteTools(makeContext({ id: longId }), { create: true, update: false }, false);
    expect(tool.id).toBe(`create_${"a".repeat(68)}_item`);
    expect(tool.id.length).toBeLessThanOrEqual(80);
  });

  it("excludes uuid, calculated and non-editable fields from schemas; includes date as string and file as a session file name", () => {
    const [createTool, updateTool] = createContextWriteTools(makeContext(), { create: true, update: true }, false);
    for (const keys of [shapeKeys(createTool), shapeKeys(updateTool)]) {
      expect(keys).toEqual(expect.arrayContaining(["price", "category", "specs", "released_at", "manual"]));
      expect(keys).not.toEqual(expect.arrayContaining(["legacy_ref", "score", "audit_note", "fts", "field", "manual_s3key"]));
    }
    expect(shapeKeys(createTool)).toEqual(expect.arrayContaining(["name", "description", "tags", "external_id"]));
    expect(shapeKeys(updateTool)).toEqual(expect.arrayContaining(["id", "external_id"]));
  });

  it("excludes fields whose name collides with a reserved runtime input key", () => {
    const context = makeContext({ fields: [...BASE_FIELDS, { name: "model", type: "text" }] });
    const [createTool, updateTool] = createContextWriteTools(context, { create: true, update: true }, false);
    for (const keys of [shapeKeys(createTool), shapeKeys(updateTool)]) {
      expect(keys).not.toEqual(expect.arrayContaining(["model"]));
      expect(keys).toEqual(expect.arrayContaining(["price", "category", "specs", "released_at"]));
    }
  });

  it("excludes hidden fields from both schemas", () => {
    const context = makeContext({
      fields: [...BASE_FIELDS, { name: "api_secret", type: "text", hidden: true }],
    });
    const [createTool, updateTool] = createContextWriteTools(context, { create: true, update: true }, false);
    for (const keys of [shapeKeys(createTool), shapeKeys(updateTool)]) {
      expect(keys).not.toEqual(expect.arrayContaining(["api_secret"]));
      expect(keys).toEqual(expect.arrayContaining(["price", "category", "specs", "released_at"]));
    }
  });

  it("requires name and required fields on create, everything optional on update", () => {
    const [createTool, updateTool] = createContextWriteTools(makeContext(), { create: true, update: true }, false);
    const createShape = (createTool.inputSchema as z.ZodObject<any>).shape;
    expect(createShape.name.isOptional()).toBe(false);
    expect(createShape.price.isOptional()).toBe(false);
    expect(createShape.category.isOptional()).toBe(true);
    const updateShape = (updateTool.inputSchema as z.ZodObject<any>).shape;
    expect(updateShape.name.isOptional()).toBe(true);
    expect(updateShape.price.isOptional()).toBe(true);
  });

  it("needsApproval follows skipApproval", () => {
    const [approved] = createContextWriteTools(makeContext(), { create: true, update: false }, false);
    expect(approved.needsApproval).toBe(true);
    const [skipped] = createContextWriteTools(makeContext(), { create: true, update: false }, true);
    expect(skipped.needsApproval).toBe(false);
  });

  describe("json field schema", () => {
    // Backward-compatibility guard (Global Constraints): a json field that
    // declares no schema must still behave exactly as it does without this
    // feature — an opaque JSON string, on every path, forever.
    it("a json field with no schema is still offered as a JSON string", () => {
      const [createTool, updateTool] = createContextWriteTools(makeContext(), { create: true, update: true }, false);
      for (const tool of [createTool, updateTool]) {
        // specs is optional (not a required field), so the description lives
        // on the wrapped inner schema, not the ZodOptional itself.
        const specs = (tool.inputSchema as z.ZodObject<any>).shape.specs as z.ZodOptional<z.ZodTypeAny>;
        expect(specs.unwrap().description).toBe("The specs of the item, as a valid JSON string.");
        expect(specs.parse('{"a":1}')).toBe('{"a":1}');
        expect(() => specs.parse({ a: 1 })).toThrow();
      }
    });

    it("a json field with a schema offers that schema to the model", () => {
      const schemaFields = BASE_FIELDS.map((f) =>
        f.name === "specs" ? { ...f, schema: z.object({ wert: z.string() }) } : f,
      );
      const [updateTool] = createContextWriteTools(makeContext({ fields: schemaFields }), { create: false, update: true }, false);
      const specs = (updateTool.inputSchema as z.ZodObject<any>).shape.specs as z.ZodOptional<z.ZodTypeAny>;
      // Minor (Task 2 review): the description text itself must be asserted,
      // not just that parsing works — a regression that dropped or reworded
      // it would otherwise pass unnoticed.
      expect(specs.unwrap().description).toBe("The specs of the item.");
      expect(specs.parse({ wert: "x" })).toEqual({ wert: "x" });
      expect(() => specs.parse({ wert: 1 })).toThrow();
    });

    describe("transport looseness (Task 2 review, Critical)", () => {
      // field.schema goes straight into this tool's inputSchema, and the `ai`
      // package parses the model's raw tool-call JSON with that schema's own
      // safeParseAsync before any Exulu code runs. z.object() strips
      // undeclared keys by default — unloosened, that silently destroys a
      // key the model sent, one layer before Task 3's chokepoint ever gets a
      // chance to refuse it with a message (the design spec's named
      // anti-goal: "never strips"). These tests parse through the REAL
      // `inputSchema` the tool exposes — the whole object, the way the model
      // actually calls the tool — not the `specs` field's subschema in
      // isolation; a test against the subschema alone would have passed
      // while the real path still dropped the key, which is exactly how
      // this defect hid the first time.
      const schemaFields = BASE_FIELDS.map((f) =>
        f.name === "specs" ? { ...f, schema: z.object({ felder: z.object({ wert: z.string() }) }) } : f,
      );
      const buildInputSchema = (): z.ZodObject<any> => {
        const [updateTool] = createContextWriteTools(
          makeContext({ fields: schemaFields }),
          { create: false, update: true },
          false,
        );
        return updateTool.inputSchema as z.ZodObject<any>;
      };

      it("keeps a top-level unknown key under the json field instead of stripping it", () => {
        const result: any = buildInputSchema().safeParse({
          specs: { felder: { wert: "x" }, unknown: "KEEP" },
        });
        expect(result.success).toBe(true);
        expect(result.data.specs.unknown).toBe("KEEP");
      });

      it("keeps an unknown key nested one level deeper under the json field", () => {
        const result: any = buildInputSchema().safeParse({
          specs: { felder: { wert: "x", unknown: "KEEP" } },
        });
        expect(result.success).toBe(true);
        expect(result.data.specs.felder.unknown).toBe("KEEP");
      });

      it("still rejects a wrong type on a declared key after loosening", () => {
        const result = buildInputSchema().safeParse({ specs: { felder: { wert: 1 } } });
        expect(result.success).toBe(false);
      });
    });
  });

  describe("merge delete marker (explicit null at the first level of a json field)", () => {
    const entry = z.object({ plan_tage: z.number().optional() });
    const buildFor = (schema: z.ZodTypeAny, opts = { create: false, update: true }): z.ZodObject<any> => {
      const fields = BASE_FIELDS.map((f) => (f.name === "specs" ? { ...f, schema } : f));
      const tools = createContextWriteTools(makeContext({ fields }), opts, false);
      return tools[0].inputSchema as z.ZodObject<any>;
    };
    const recordSchema = z.record(z.string(), entry);
    // `b` is optional: a required declared key a patch omits is refused by transport
    // already (pre-existing, unrelated to null entries).
    const objectSchema = z.object({ a: entry, b: z.string().optional() });

    it("record-rooted: a null entry parses under merge and survives parsing", () => {
      const result: any = buildFor(recordSchema).safeParse({
        specs: { keep: { plan_tage: 2 }, gone: null },
        merge: ["specs"],
      });
      expect(result.success).toBe(true);
      expect(result.data.specs).toEqual({ keep: { plan_tage: 2 }, gone: null });
      expect("gone" in result.data.specs).toBe(true);
    });

    it("record-rooted: a wrong type for an entry is still rejected", () => {
      expect(buildFor(recordSchema).safeParse({ specs: { k: "x" } }).success).toBe(false);
      expect(buildFor(recordSchema).safeParse({ specs: { k: { plan_tage: "x" } } }).success).toBe(false);
    });

    it("record-rooted: a null one level deeper is still refused by transport as before", () => {
      expect(buildFor(recordSchema).safeParse({ specs: { k: { plan_tage: null } } }).success).toBe(false);
    });

    it("record-rooted: an unknown key inside an entry still passes transport", () => {
      const result: any = buildFor(recordSchema).safeParse({ specs: { k: { plan_tage: 1, extra: "KEEP" } } });
      expect(result.success).toBe(true);
      expect(result.data.specs.k.extra).toBe("KEEP");
    });

    it("object-rooted: a null for a declared key parses and survives; a wrong type is still rejected", () => {
      const result: any = buildFor(objectSchema).safeParse({ specs: { a: null }, merge: ["specs"] });
      expect(result.success).toBe(true);
      expect(result.data.specs).toEqual({ a: null });
      expect(buildFor(objectSchema).safeParse({ specs: { b: 1 } }).success).toBe(false);
      expect(buildFor(objectSchema).safeParse({ specs: { a: { plan_tage: null } } }).success).toBe(false);
    });

    it("the create tool does not accept null entries (no merge there)", () => {
      const create = buildFor(recordSchema, { create: true, update: false });
      expect(create.safeParse({ price: 1, specs: { gone: null } }).success).toBe(false);
    });

    it("write step: merge with a null entry deletes that key and keeps the others", async () => {
      const { prepareItemWrite } = await import("@SRC/exulu/item-write");
      const fields = [{ name: "specs", type: "json", schema: recordSchema }] as any;
      const result = prepareItemWrite({
        fields,
        existing: { specs: { keep: { plan_tage: 1 }, gone: { plan_tage: 5 } } },
        input: { specs: { keep: { plan_tage: 2 }, gone: null } },
        merge: ["specs"],
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.values.specs).toEqual({ keep: { plan_tage: 2 } });
    });

    it("write step: the same null entry WITHOUT merge is refused, never stored", async () => {
      const { prepareItemWrite } = await import("@SRC/exulu/item-write");
      for (const [schema, input] of [
        [recordSchema, { keep: { plan_tage: 2 }, gone: null }],
        [objectSchema, { a: null, b: "x" }],
      ] as const) {
        const fields = [{ name: "specs", type: "json", schema }] as any;
        const result = prepareItemWrite({ fields, existing: null, input: { specs: input } });
        expect(result.ok).toBe(false);
      }
    });
  });

  describe("create execute", () => {
    const run = async (params: Record<string, unknown>, context = makeContext()) => {
      const [tool] = createContextWriteTools(context, { create: true, update: false }, false);
      const result = await (tool.tool.execute as any)({ user, exuluConfig, ...params }, { toolCallId: "t", messages: [] });
      return { result, context };
    };

    it("refuses to create for an unauthenticated (guest) user", async () => {
      const { result, context } = await run({ name: "Widget", price: 1, user: undefined });
      expect(context.createItem).not.toHaveBeenCalled();
      expect(result.result).toContain("authenticat");
    });

    it("stamps created_by, copies only content keys, calls createItem without upsert", async () => {
      const { result, context } = await run({
        name: "Widget",
        price: 9.5,
        category: "hardware",
        junk_runtime_key: "ignore-me",
      });
      expect(context.createItem).toHaveBeenCalledWith(
        { name: "Widget", price: 9.5, category: "Hardware", created_by: "7" },
        exuluConfig,
        7,
        "role-1",
        false,
      );
      expect(result.result).toContain("new-1");
    });

    it("rejects out-of-enum values with the allowed list instead of writing", async () => {
      const { result, context } = await run({ name: "Widget", price: 1, category: "Nonsense" });
      expect(context.createItem).not.toHaveBeenCalled();
      expect(result.result).toContain("Hardware, Software");
    });

    it("reports queued jobs", async () => {
      const context = makeContext({ createItem: jest.fn(async () => ({ item: { id: "new-2" }, job: "job-9" })) });
      const { result } = await run({ name: "Widget", price: 1 }, context);
      expect(result.result).toContain("job-9");
    });

    it("returns errors as result strings", async () => {
      const context = makeContext({ createItem: jest.fn(async () => { throw new Error("boom"); }) });
      const { result } = await run({ name: "Widget", price: 1 }, context);
      expect(result.result).toContain("boom");
    });
  });

  describe("update execute", () => {
    const run = async (params: Record<string, unknown>, context = makeContext()) => {
      const [tool] = createContextWriteTools(context, { create: false, update: true }, false);
      const result = await (tool.tool.execute as any)({ user, exuluConfig, ...params }, { toolCallId: "t", messages: [] });
      return { result, context };
    };

    it("requires id or external_id", async () => {
      const { result, context } = await run({ name: "x" });
      expect(context.getItem).not.toHaveBeenCalled();
      expect(result.result).toContain("id or external_id");
    });

    it("uses the same generic message for missing rows and denied access", async () => {
      const missing = makeContext({ getItem: jest.fn(async () => undefined) });
      const { result: r1 } = await run({ id: "nope", name: "x" }, missing);

      writeGate.mockResolvedValue(false);
      const denied = makeContext({
        getItem: jest.fn(async () => ({ id: "item-1", rights_mode: "private", created_by: "8" })),
      });
      const { result: r2, context } = await run({ id: "item-1", name: "x" }, denied);

      expect(r1.result).toBe(r2.result);
      expect(context.updateItem).not.toHaveBeenCalled();
    });

    it("resolves external_id, patches only provided fields, returns the fresh row", async () => {
      writeGate.mockResolvedValue(true);
      const existing = { id: "item-1", rights_mode: "public", name: "Old", price: 1 };
      const fresh = { id: "item-1", name: "Old", price: 25, category: "Hardware" };
      const context = makeContext({
        getItem: jest
          .fn()
          .mockResolvedValueOnce(existing) // lookup by external_id
          .mockResolvedValueOnce(fresh), // re-fetch after update
      });
      const { result } = await run({ external_id: "ext-1", price: 25 }, context);
      expect(context.getItem).toHaveBeenNthCalledWith(1, { item: { id: undefined, external_id: "ext-1" } });
      // external_id is lookup-only: the patch must not write it back.
      expect(context.updateItem).toHaveBeenCalledWith(
        { id: "item-1", price: 25 },
        exuluConfig,
        7,
        "role-1",
        undefined,
        undefined,
        undefined,
      );
      expect(result.result).toContain('"price":25');
    });

    it("refuses an empty patch", async () => {
      writeGate.mockResolvedValue(true);
      const context = makeContext({ getItem: jest.fn(async () => ({ id: "item-1", rights_mode: "public" })) });
      const { result } = await run({ id: "item-1" }, context);
      expect(context.updateItem).not.toHaveBeenCalled();
      expect(result.result).toContain("No fields");
    });

    it("forwards a merge list to context.updateItem as the merge argument, not as part of the patch", async () => {
      writeGate.mockResolvedValue(true);
      const context = makeContext({
        getItem: jest.fn(async () => ({ id: "item-1", rights_mode: "public", specs: { a: 1 } })),
      });
      await run({ id: "item-1", specs: { b: 2 }, merge: ["specs"] }, context);
      expect(context.updateItem).toHaveBeenCalledWith(
        { id: "item-1", specs: { b: 2 } },
        exuluConfig,
        7,
        "role-1",
        undefined,
        undefined,
        ["specs"],
      );
    });

    it("omitting merge entirely still calls updateItem with undefined (today's replace behaviour)", async () => {
      writeGate.mockResolvedValue(true);
      const context = makeContext({
        getItem: jest.fn(async () => ({ id: "item-1", rights_mode: "public", specs: { a: 1 } })),
      });
      await run({ id: "item-1", specs: { b: 2 } }, context);
      expect(context.updateItem).toHaveBeenCalledWith(
        { id: "item-1", specs: { b: 2 } },
        exuluConfig,
        7,
        "role-1",
        undefined,
        undefined,
        undefined,
      );
    });
  });

  describe("the merge wire parameter", () => {
    it("the update tool offers a merge list naming the json fields when the context has one", () => {
      const [, updateTool] = createContextWriteTools(makeContext(), { create: true, update: true }, false);
      const shape = (updateTool.inputSchema as z.ZodObject<any>).shape;
      expect(shape.merge).toBeDefined();
      expect(shape.merge.isOptional()).toBe(true);
      expect(shape.merge.description).toContain("specs");
    });

    it("the merge description tells the model the two things that bite: an unmatched name is refused, and overlapping merges lose writes", () => {
      // Final review, Important 7 (and Important 1): this description is
      // the only place the model learns what merge does. It used to promise
      // "other stored keys are kept" unconditionally, with the
      // serialized-only limitation recorded nowhere a model or a human
      // reads, and said nothing about a name that matches no field in the
      // call -- which used to degrade into a destructive replace.
      const [, updateTool] = createContextWriteTools(makeContext(), { create: true, update: true }, false);
      const shape = (updateTool.inputSchema as z.ZodObject<any>).shape;
      expect(shape.merge.description).toContain("refused, not ignored");
      expect(shape.merge.description).toContain("Do not run two merges on the same item at once");
    });

    it("the create tool never offers merge — there is nothing stored yet to merge into", () => {
      const [createTool] = createContextWriteTools(makeContext(), { create: true, update: false }, false);
      const shape = (createTool.inputSchema as z.ZodObject<any>).shape;
      expect(shape.merge).toBeUndefined();
    });

    it("a context with no json field never offers merge on update either", () => {
      const noJsonFields = BASE_FIELDS.filter((f) => f.type !== "json");
      const [updateTool] = createContextWriteTools(
        makeContext({ fields: noJsonFields }),
        { create: false, update: true },
        false,
      );
      const shape = (updateTool.inputSchema as z.ZodObject<any>).shape;
      expect(shape.merge).toBeUndefined();
    });
  });
});

describe("collectKbWriteTools", () => {
  const agentWith = (knowledgeBases: Record<string, unknown>, skip = false) =>
    ({
      id: "agent-1",
      tools: [
        {
          id: KB_EDITOR_TOOL_ID,
          type: "function",
          config: [
            { name: "knowledge_bases", type: "json", variable: JSON.stringify(knowledgeBases) },
            { name: "skip_approval", type: "boolean", variable: skip ? "true" : "false" },
          ],
        },
      ],
    }) as any;

  it("expands configured contexts into tools and skips vanished contexts silently", () => {
    const contexts = [makeContext(), makeContext({ id: "faq", name: "FAQ" })];
    const tools = collectKbWriteTools(
      agentWith({
        products: { create: true, update: true },
        faq: { create: true, update: false },
        removed_ctx: { create: true, update: true },
      }),
      contexts,
    );
    expect(tools.map((t) => t.id).sort()).toEqual([
      "create_faq_item",
      "create_products_item",
      "find_faq_items",
      "find_products_items",
      "get_faq_item",
      "get_products_item",
      "statistics_faq_items",
      "statistics_products_items",
      "update_products_item",
    ]);
  });

  // Write implies read: every configured context also gets the two read
  // tools, so an agent that may edit a knowledge base never has to abuse a
  // no-op update to see what it is editing.
  it("gives a create+update context four tools and an update-only context three", () => {
    const both = collectKbWriteTools(agentWith({ products: { create: true, update: true } }), [makeContext()]);
    expect(both.map((t) => t.id).sort()).toEqual([
      "create_products_item",
      "find_products_items",
      "get_products_item",
      "statistics_products_items",
      "update_products_item",
    ]);
    const updateOnly = collectKbWriteTools(agentWith({ products: { create: false, update: true } }), [makeContext()]);
    expect(updateOnly.map((t) => t.id).sort()).toEqual([
      "find_products_items",
      "get_products_item",
      "statistics_products_items",
      "update_products_item",
    ]);
  });

  it("returns nothing without the entry, without contexts, or without an agent", () => {
    expect(collectKbWriteTools({ id: "a", tools: [] } as any, [makeContext()])).toEqual([]);
    expect(collectKbWriteTools(agentWith({ products: { create: true, update: false } }), [])).toEqual([]);
    expect(collectKbWriteTools(undefined, [makeContext()])).toEqual([]);
  });

  it("propagates skip_approval to the generated tools", () => {
    const tools = collectKbWriteTools(agentWith({ products: { create: true, update: false } }, true), [makeContext()]);
    expect(tools.find((t) => t.id === "create_products_item")?.needsApproval).toBe(false);
  });

  it("never asks approval for the read tools, even when the writes do", () => {
    const tools = collectKbWriteTools(agentWith({ products: { create: true, update: true } }, false), [makeContext()]);
    const approval = Object.fromEntries(tools.map((t) => [t.id, t.needsApproval]));
    expect(approval).toEqual({
      create_products_item: true,
      update_products_item: true,
      get_products_item: false,
      find_products_items: false,
      statistics_products_items: false,
    });
  });
});

describe("createKbEditorPickerTool", () => {
  it("builds the display-only picker entry with the stored-config contract", () => {
    const picker = createKbEditorPickerTool();
    expect(picker.id).toBe(KB_EDITOR_TOOL_ID);
    expect(picker.category).toBe("default");
    expect(picker.type).toBe("function");
    expect(picker.config.map((c) => c.name)).toEqual(["knowledge_bases", "skip_approval"]);
    expect(picker.config.map((c) => c.type)).toEqual(["json", "boolean"]);
  });

  it("tells the editor that the entry expands into create, update, get, find and statistics tools", () => {
    expect(createKbEditorPickerTool().description).toContain("create, update, get, find and statistics");
  });
});

describe("file fields (session files)", () => {
  const uploads = { fileUploads: { s3Bucket: "b", s3prefix: "imp" } } as any;
  const fileContext = (allowed?: string[]) =>
    makeContext({
      fields: [
        { name: "price", type: "number" },
        { name: "manual", type: "file", ...(allowed ? { allowedFileTypes: allowed } : {}) },
      ],
    });
  const run = async (params: Record<string, unknown>, context: any, copyObject = jest.fn(async () => {})) => {
    const [tool] = createContextWriteTools(context, { create: true, update: false }, false, { copyObject });
    const result = await (tool.tool.execute as any)(
      { user, exuluConfig: uploads, sessionID: "sess-1", ...params },
      { toolCallId: "t", messages: [] },
    );
    return { result, context, copyObject };
  };

  it("copies the session file to the user's upload prefix and stores the key in the _s3key column", async () => {
    const { result, context, copyObject } = await run({ name: "Manual", manual: "guide.pdf" }, fileContext());
    expect(copyObject).toHaveBeenCalledTimes(1);
    const [source, dest, cfg] = (copyObject as jest.Mock).mock.calls[0];
    expect(source).toBe("imp/user_7/sessions/sess-1/guide.pdf");
    expect(dest).toMatch(/^imp\/user_7\/[0-9a-f-]{36}-_EXULU_guide\.pdf$/);
    expect(cfg).toBe(uploads);
    const written = (context.createItem as jest.Mock).mock.calls[0][0];
    expect(written.manual_s3key).toBe(dest);
    expect(written.manual).toBeUndefined();
    expect(result.result).toContain("new-1");
  });

  it("reads the file from the session owner's prefix when the session is shared", async () => {
    const copyObject = jest.fn(async () => {});
    const [tool] = createContextWriteTools(fileContext(), { create: true, update: false }, false, { copyObject, sessionOwnerId: 3 });
    await (tool.tool.execute as any)({ user, exuluConfig: uploads, sessionID: "sess-1", name: "M", manual: "a.pdf" }, { toolCallId: "t", messages: [] });
    expect((copyObject as jest.Mock).mock.calls[0][0]).toBe("imp/user_3/sessions/sess-1/a.pdf");
    expect((copyObject as jest.Mock).mock.calls[0][1]).toMatch(/^imp\/user_7\//);
  });

  it("rejects a name with a path, a disallowed type, and a file the session does not have", async () => {
    const pathy = await run({ name: "M", manual: "../secret.pdf" }, fileContext());
    expect(pathy.copyObject).not.toHaveBeenCalled();
    expect(pathy.result.result).toContain("bare file name");

    const wrongType = await run({ name: "M", manual: "notes.txt" }, fileContext([".pdf", ".docx"]));
    expect(wrongType.copyObject).not.toHaveBeenCalled();
    expect(wrongType.result.result).toContain(".pdf, .docx");

    const missing = await run({ name: "M", manual: "gone.pdf" }, fileContext(), jest.fn(async () => { throw new Error("NoSuchKey"); }));
    expect(missing.context.createItem).not.toHaveBeenCalled();
    expect(missing.result.result).toContain("not among this session's files");
  });

  it("needs file uploads to be configured", async () => {
    const [tool] = createContextWriteTools(fileContext(), { create: true, update: false }, false, { copyObject: jest.fn() });
    const result = await (tool.tool.execute as any)({ user, exuluConfig: {}, sessionID: "s", name: "M", manual: "a.pdf" }, { toolCallId: "t", messages: [] });
    expect(result.result).toContain("not configured");
  });

  it("leaves the file alone on update when the field is omitted", async () => {
    const context = fileContext();
    context.getItem.mockResolvedValue({ id: "item-1" });
    writeGate.mockResolvedValue(true);
    const copyObject = jest.fn(async () => {});
    const [tool] = createContextWriteTools(context, { create: false, update: true }, false, { copyObject });
    await (tool.tool.execute as any)({ user, exuluConfig: uploads, sessionID: "s", id: "item-1", price: 2 }, { toolCallId: "t", messages: [] });
    expect(copyObject).not.toHaveBeenCalled();
    const patch = (context.updateItem as jest.Mock).mock.calls[0][0];
    expect(patch).toEqual({ price: 2, id: "item-1" });
  });
});

// Final fix wave, Important 3: the public agent surface is a GUEST surface
// even for a signed-in visitor (src/exulu/public-surface.ts). The write tools
// keyed "guest" off `!user?.id` alone, so a signed-in person opening a
// guest-published agent's public link could write to the agent's knowledge
// bases from a page that renders without any of the write affordances.
describe("the public agent surface gets guest treatment", () => {
  const publicReq = { headers: { "x-public-surface": "1" } } as any;

  beforeEach(() => jest.clearAllMocks());

  it("refuses a create from the public surface, without touching the context", async () => {
    const context = makeContext();
    const [tool] = createContextWriteTools(context, { create: true, update: false }, false);
    const result = await (tool!.tool.execute as any)(
      { user, exuluConfig, req: publicReq, name: "Widget", price: 1 },
      { toolCallId: "t", messages: [] },
    );
    expect(context.createItem).not.toHaveBeenCalled();
    expect(result.result).toContain("authenticat");
  });

  it("refuses an update from the public surface, without looking the item up", async () => {
    writeGate.mockResolvedValue(true);
    const context = makeContext({ getItem: jest.fn(async () => ({ id: "item-1", rights_mode: "public" })) });
    const [tool] = createContextWriteTools(context, { create: false, update: true }, false);
    const result = await (tool!.tool.execute as any)(
      { user, exuluConfig, req: publicReq, id: "item-1", name: "New" },
      { toolCallId: "t", messages: [] },
    );
    expect(context.getItem).not.toHaveBeenCalled();
    expect(context.updateItem).not.toHaveBeenCalled();
    expect(result.result).toContain("authenticat");
  });
});

describe("decimal fields", () => {
  const decimalContext = () =>
    makeContext({ fields: [...BASE_FIELDS, { name: "amount", type: "decimal" }] });

  it("accepts a decimal as a string or a number, rejects a boolean, and documents the format", () => {
    const [createTool] = createContextWriteTools(decimalContext(), { create: true, update: false }, false);
    const schema = createTool.inputSchema as z.ZodObject<any>;
    const base = { name: "Widget", price: 1 };
    expect(schema.safeParse({ ...base, amount: "12.50" }).success).toBe(true);
    expect(schema.safeParse({ ...base, amount: 12.5 }).success).toBe(true);
    expect(schema.safeParse({ ...base, amount: true }).success).toBe(false);
    expect(schema.shape.amount.unwrap().description).toBe(
      'The amount of the item, as a decimal number with at most 4 decimals, e.g. "1234.56".',
    );
  });
});
