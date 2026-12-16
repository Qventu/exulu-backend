/**
 * sidekick_read: the one tool through which the Sidekick reads the instance.
 * It runs a GraphQL query as the acting user, so every resolver-level access
 * check applies as for the UI, and it never hands secret values to the model.
 */
import {
  isInterfaceType,
  isObjectType,
  Kind,
  parse,
  TypeInfo,
  visit,
  visitWithTypeInfo,
  type ASTVisitor,
  type DocumentNode,
  type FieldNode,
  type GraphQLSchema,
} from "graphql";
import { z } from "zod";

import { ExuluTool } from "@SRC/exulu/tool";
import { getGraphqlSchema, runGraphqlAs } from "@SRC/graphql/in-process";

export const MAX_READ_CHARS = 40_000;

/**
 * Keys deleted from every result, at any depth. The first six are the brief's
 * list; apikey, temporary_token (users), verify_token and secrets
 * (agent_channels) are the other hidden or secret-holding fields in
 * core-schema.ts and schemas.ts. WorkflowTrigger.webhook_url embeds the
 * routine's webhook secret in its path, and signing_secret_once is the
 * freshly generated signing key.
 */
const SECRET_KEYS = new Set([
  "guest_password_hash",
  "password_hash",
  "password",
  "anthropic_token",
  "secret",
  "signing_secret",
  "apikey",
  "temporary_token",
  "verify_token",
  "secrets",
  "webhook_url",
  "signing_secret_once",
]);

export type SidekickReadOutput =
  | { type: "sidekick_read"; data: unknown; truncated: boolean; result: string }
  | { type: "sidekick_error"; result: string };

class Rejected extends Error {}

/**
 * One walker over the whole document. The accepted language is narrow on
 * purpose: no fragments, aliases or directives, so output keys equal field
 * names and key-based redaction is sound, and `@skip` cannot hide the
 * `encrypted` field that the value rule relies on.
 */
const walk = (doc: DocumentNode, schema?: GraphQLSchema): void => {
  const typeInfo = schema ? new TypeInfo(schema) : undefined;
  const reject = (message: string): never => {
    throw new Rejected(message);
  };
  const visitor: ASTVisitor = {
    FragmentDefinition: () => reject("Fragments are not accepted; select the fields directly."),
    FragmentSpread: () => reject("Fragment spreads are not accepted; select the fields directly."),
    InlineFragment: () => reject("Inline fragments are not accepted; select the fields directly."),
    Directive: () => reject("Directives (such as @skip and @include) are not accepted."),
    Field: (node) => {
      if (node.alias) reject(`Aliases are not accepted (${node.alias.value}: ${node.name.value}); select the field by its own name.`);
    },
    SelectionSet: (node) => {
      const fields = node.selections.filter((s): s is FieldNode => s.kind === Kind.FIELD);
      if (!fields.some((f) => f.name.value === "value")) return;
      const parent = typeInfo?.getParentType();
      const guarded = !schema || (isObjectType(parent) || isInterfaceType(parent) ? "encrypted" in parent.getFields() : false);
      if (guarded && !fields.some((f) => f.name.value === "encrypted")) {
        reject("Select `encrypted` beside `value`, so secret values can be withheld.");
      }
    },
  };
  visit(doc, typeInfo ? visitWithTypeInfo(typeInfo, visitor) : visitor);
};

export const assertQueryOnly = (
  source: string,
  schema?: GraphQLSchema,
): { ok: true } | { ok: false; error: string } => {
  let doc: DocumentNode;
  try {
    doc = parse(source);
  } catch (e) {
    return { ok: false, error: `Not a valid GraphQL document: ${e instanceof Error ? e.message : String(e)}` };
  }
  const operations = doc.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
  if (operations.length !== 1) return { ok: false, error: "Send exactly one query operation." };
  const op = operations[0];
  if (!op || op.kind !== Kind.OPERATION_DEFINITION || op.operation !== "query") {
    return { ok: false, error: "Only queries are allowed; this tool cannot change anything." };
  }
  try {
    walk(doc, schema);
  } catch (e) {
    if (e instanceof Rejected) return { ok: false, error: e.message };
    throw e;
  }
  return { ok: true };
};

export const redactSecrets = (data: unknown): unknown => {
  if (Array.isArray(data)) return data.map(redactSecrets);
  if (data === null || typeof data !== "object") return data;
  const record = data as Record<string, unknown>;
  const encrypted = record.encrypted === true;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (SECRET_KEYS.has(key)) continue;
    if (key === "value" && encrypted) continue;
    out[key] = redactSecrets(value);
  }
  return out;
};

const fail = (result: string): SidekickReadOutput => ({ type: "sidekick_error", result });

export const createSidekickReadTool = (deps: { run?: typeof runGraphqlAs; schema?: () => GraphQLSchema | undefined } = {}): ExuluTool => {
  const run = deps.run ?? runGraphqlAs;
  const getSchema = deps.schema ?? getGraphqlSchema;
  return new ExuluTool({
    id: "sidekick_read",
    name: "sidekick_read",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: false,
    description:
      "Read anything the current user may see on this instance by sending a GraphQL query. Queries only, nothing can be changed. Secret values are never returned. Fragments, aliases and directives are not accepted. Large results may be truncated, so select only the fields you need and page through lists; `data` is null when the result was truncated, so read `result`.",
    inputSchema: z.object({
      query: z.string().describe("A single GraphQL query document."),
      variables: z.record(z.string(), z.unknown()).optional().describe("Variables for the query."),
    }),
    execute: async (params: any): Promise<SidekickReadOutput> => {
      const { user } = params;
      if (!user?.id) return fail("Reading requires a signed-in user.");
      const checked = assertQueryOnly(String(params.query ?? ""), getSchema());
      if (!checked.ok) return fail(checked.error);
      const outcome = await run(user, params.query, params.variables);
      if (outcome.errors?.length) return fail(outcome.errors[0]?.message ?? "The query failed.");
      const data = redactSecrets(outcome.data ?? null);
      const json = JSON.stringify(data) ?? "null";
      const truncated = json.length > MAX_READ_CHARS;
      return {
        type: "sidekick_read",
        data: truncated ? null : data,
        truncated,
        result: truncated ? json.slice(0, MAX_READ_CHARS) : json,
      };
    },
  });
};
