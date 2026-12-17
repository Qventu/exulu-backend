import { z } from "zod";
import { isStrictCompatibleJsonSchema, relaxNonStrictResponseFormat } from "./strict-json-schema";
import { createTaggedFetch } from "./tags";

const responseFormat = (schema: unknown, strict = true) => ({
  type: "json_schema",
  json_schema: { name: "response", schema, strict },
});

describe("isStrictCompatibleJsonSchema — what OpenAI/Azure accept with strict: true", () => {
  it("accepts an object whose every property is required", () => {
    expect(
      isStrictCompatibleJsonSchema(z.toJSONSchema(z.object({ a: z.boolean(), b: z.string().nullable() }))),
    ).toBe(true);
  });

  it("rejects the retrieval pipeline's doc/page schema: its optional fields are not in required", () => {
    const docPage = z.object({
      hasFilenameHint: z.boolean(),
      filenameHints: z.array(z.string()).optional(),
      hasPageHint: z.boolean(),
      pageNumber: z.number().int().nullable().optional(),
    });
    expect(isStrictCompatibleJsonSchema(z.toJSONSchema(docPage))).toBe(false);
  });

  it("rejects an optional field nested in an array item or a union branch", () => {
    const inArray = z.object({ rows: z.array(z.object({ a: z.string(), b: z.string().optional() })) });
    const inUnion = z.object({ v: z.union([z.object({ a: z.string().optional() }), z.null()]) });
    expect(isStrictCompatibleJsonSchema(z.toJSONSchema(inArray))).toBe(false);
    expect(isStrictCompatibleJsonSchema(z.toJSONSchema(inUnion))).toBe(false);
  });

  it("rejects an object that allows additional properties", () => {
    expect(
      isStrictCompatibleJsonSchema({ type: "object", properties: { a: { type: "string" } }, required: ["a"] }),
    ).toBe(false);
    expect(isStrictCompatibleJsonSchema({ type: "object", additionalProperties: { type: "string" } })).toBe(false);
  });

  it("looks inside $defs", () => {
    expect(
      isStrictCompatibleJsonSchema({
        type: "object",
        properties: { n: { $ref: "#/$defs/node" } },
        required: ["n"],
        additionalProperties: false,
        $defs: { node: { type: "object", properties: { a: { type: "string" } }, additionalProperties: false } },
      }),
    ).toBe(false);
  });
});

describe("relaxNonStrictResponseFormat", () => {
  const optionalSchema = z.toJSONSchema(z.object({ a: z.boolean(), b: z.string().optional() }));
  const requiredSchema = z.toJSONSchema(z.object({ a: z.boolean(), b: z.string() }));

  it("turns strict off for a schema strict mode would refuse", () => {
    const body: Record<string, any> = { response_format: responseFormat(optionalSchema) };
    expect(relaxNonStrictResponseFormat(body)).toBe(true);
    expect(body.response_format.json_schema.strict).toBe(false);
    expect(body.response_format.json_schema.schema).toEqual(optionalSchema);
  });

  it("keeps strict for a schema that satisfies it", () => {
    const body: Record<string, any> = { response_format: responseFormat(requiredSchema) };
    expect(relaxNonStrictResponseFormat(body)).toBe(false);
    expect(body.response_format.json_schema.strict).toBe(true);
  });

  it("leaves bodies without a strict json_schema response format alone", () => {
    for (const body of [
      {},
      { response_format: { type: "json_object" } },
      { response_format: responseFormat(optionalSchema, false) },
      { response_format: { type: "json_schema", json_schema: { name: "response", schema: optionalSchema } } },
      { response_format: "weird" },
    ]) {
      const before = JSON.stringify(body);
      expect(relaxNonStrictResponseFormat(body as Record<string, unknown>)).toBe(false);
      expect(JSON.stringify(body)).toBe(before);
    }
  });
});

describe("createTaggedFetch — the one place every LiteLLM chat request passes", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("sends a non-strict-compatible structured-output schema with strict: false", async () => {
    const sent: any[] = [];
    globalThis.fetch = jest.fn(async (_url: any, init: any) => {
      sent.push(JSON.parse(init.body));
      return new Response("{}");
    }) as any;
    const schema = z.toJSONSchema(z.object({ a: z.boolean(), b: z.array(z.string()).optional() }));
    await createTaggedFetch(["t"])("http://litellm/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "azure/gpt-4o", response_format: responseFormat(schema) }),
    });
    expect(sent[0].response_format.json_schema.strict).toBe(false);
    expect(sent[0].metadata.tags).toEqual(["t"]);
  });
});
