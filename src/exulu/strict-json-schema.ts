/**
 * Structured-output schemas and OpenAI's "strict" mode.
 *
 * The openai-compatible provider sends every `Output.object({ schema })` as
 * `response_format: { type: "json_schema", json_schema: { strict: true } }`.
 * Strict mode only accepts a subset of JSON Schema: every object must list ALL
 * of its properties in `required` and set `additionalProperties: false`. A zod
 * `.optional()` field breaks the first rule, and OpenAI / Azure OpenAI then
 * refuse the whole request with 400 ("'required' is required to be supplied
 * and to be an array including every key in properties"). Vertex Gemini does
 * not enforce this, which is why the retrieval pipeline's schemas worked there
 * and failed on every call on an Azure deployment.
 *
 * With `strict: false` the same schema is accepted and still guides the model,
 * so a schema that strict mode would refuse is sent non-strict instead.
 */

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const SUBSCHEMA_KEYS = ["items", "not", "if", "then", "else", "additionalProperties"] as const;
const SUBSCHEMA_LIST_KEYS = ["anyOf", "oneOf", "allOf", "prefixItems"] as const;
const SUBSCHEMA_MAP_KEYS = ["properties", "$defs", "definitions"] as const;

/** True when OpenAI's strict structured-output mode accepts this JSON Schema's object rules. */
export function isStrictCompatibleJsonSchema(schema: unknown): boolean {
  if (!isObject(schema)) return true;

  const properties = isObject(schema.properties) ? schema.properties : undefined;
  const describesObject =
    properties !== undefined ||
    schema.type === "object" ||
    (Array.isArray(schema.type) && schema.type.includes("object"));

  if (describesObject) {
    if (schema.additionalProperties !== false) return false;
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of Object.keys(properties ?? {})) {
      if (!required.includes(key)) return false;
    }
  }

  for (const key of SUBSCHEMA_KEYS) {
    if (isObject(schema[key]) && !isStrictCompatibleJsonSchema(schema[key])) return false;
  }
  for (const key of SUBSCHEMA_LIST_KEYS) {
    const list = schema[key];
    if (Array.isArray(list) && !list.every(isStrictCompatibleJsonSchema)) return false;
  }
  for (const key of SUBSCHEMA_MAP_KEYS) {
    const map = schema[key];
    if (isObject(map) && !Object.values(map).every(isStrictCompatibleJsonSchema)) return false;
  }
  return true;
}

/**
 * Mutates a chat-completions request body: a `json_schema` response format
 * marked strict whose schema strict mode would refuse is switched to
 * `strict: false`. Returns whether it changed anything.
 */
export function relaxNonStrictResponseFormat(body: JsonObject): boolean {
  const responseFormat = body.response_format;
  if (!isObject(responseFormat) || responseFormat.type !== "json_schema") return false;
  const jsonSchema = responseFormat.json_schema;
  if (!isObject(jsonSchema) || jsonSchema.strict !== true) return false;
  if (isStrictCompatibleJsonSchema(jsonSchema.schema)) return false;
  jsonSchema.strict = false;
  return true;
}
