/**
 * The "shown" form of a connector tool: what the review card shows and, exactly the same, what the
 * agent's model is offered. The pinned definition stays the full one (and the fingerprint is taken over
 * it), but provider text the reviewer did not see never reaches the model: the description is cut at
 * 2000 characters, and the input schema keeps its structure only, plus the description of each listed
 * top-level property cut at 300 characters.
 */

export const SHOWN_DESCRIPTION_CHARS = 2000;
export const SHOWN_PROPERTY_DESCRIPTION_CHARS = 300;
/** At most this many top-level inputs are listed (and keep their description). */
export const SHOWN_INPUTS_MAX = 40;

export type ShownInput = { name: string; type: string; required: boolean; description: string };
export type ShownTool = {
  description: string;
  descriptionTruncated: boolean;
  /** The input schema as offered to the model. */
  inputSchema: unknown;
  inputs: ShownInput[];
  inputsTruncated: boolean;
};

/** Structural keywords that are kept; every other keyword (description, title, examples, default, $comment, x-…) is dropped. */
const KEPT = new Set([
  "type", "required", "enum", "const", "format", "pattern", "nullable",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "minLength", "maxLength", "minItems", "maxItems", "uniqueItems", "minContains", "maxContains",
  "minProperties", "maxProperties", "dependentRequired", "$ref",
  "contentEncoding", "contentMediaType", "readOnly", "writeOnly", "deprecated",
]);
/** Keywords whose value is one schema. */
const ONE_SCHEMA = new Set(["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedItems", "unevaluatedProperties", "additionalItems"]);
/** Keywords whose value is a list of schemas. */
const SCHEMA_LIST = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
/** Keywords whose value maps names to schemas. */
const SCHEMA_MAP = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const stripSchema = (schema: unknown): unknown => {
  if (typeof schema === "boolean") return schema;
  if (!isObject(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (KEPT.has(key)) out[key] = structuredClone(value);
    else if (ONE_SCHEMA.has(key)) out[key] = Array.isArray(value) ? value.map(stripSchema) : stripSchema(value);
    else if (SCHEMA_LIST.has(key) && Array.isArray(value)) out[key] = value.map(stripSchema);
    else if (SCHEMA_MAP.has(key) && isObject(value)) {
      const map: Record<string, unknown> = {};
      for (const [name, sub] of Object.entries(value)) {
        Object.defineProperty(map, name, { value: stripSchema(sub), enumerable: true, writable: true, configurable: true });
      }
      out[key] = map;
    }
  }
  return out;
};

const typeOf = (schema: unknown): string => {
  if (!isObject(schema)) return "any";
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type)) return schema.type.filter((t) => typeof t === "string").join(" | ") || "any";
  if (Array.isArray(schema.enum)) return "enum";
  return "any";
};

const cutDescription = (schema: unknown): string => {
  const text = isObject(schema) && typeof schema.description === "string" ? schema.description : "";
  return text.slice(0, SHOWN_PROPERTY_DESCRIPTION_CHARS);
};

/** The one function both the review output and the per-turn tool builder use. */
export const shownForm = (tool: { description?: string; inputSchema?: unknown }): ShownTool => {
  const full = tool.description ?? "";
  const descriptionTruncated = full.length > SHOWN_DESCRIPTION_CHARS;
  const description = descriptionTruncated ? full.slice(0, SHOWN_DESCRIPTION_CHARS) : full;

  const inputSchema = stripSchema(tool.inputSchema);
  const inputs: ShownInput[] = [];
  let inputsTruncated = false;
  const rawProps = isObject(tool.inputSchema) && isObject(tool.inputSchema.properties) ? tool.inputSchema.properties : null;
  if (rawProps && isObject(inputSchema) && isObject(inputSchema.properties)) {
    const required = Array.isArray((tool.inputSchema as Record<string, unknown>).required)
      ? ((tool.inputSchema as Record<string, unknown>).required as unknown[])
      : [];
    const names = Object.keys(rawProps);
    inputsTruncated = names.length > SHOWN_INPUTS_MAX;
    for (const name of names.slice(0, SHOWN_INPUTS_MAX)) {
      const raw = rawProps[name];
      const text = cutDescription(raw);
      inputs.push({ name, type: typeOf(raw), required: required.includes(name), description: text });
      const offered = (inputSchema.properties as Record<string, unknown>)[name];
      if (text && isObject(offered)) offered.description = text;
    }
  }
  return { description, descriptionTruncated, inputSchema, inputs, inputsTruncated };
};
