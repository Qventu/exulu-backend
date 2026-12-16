/**
 * sidekick_read: the one tool through which the Sidekick reads the instance.
 * It runs a GraphQL query as the acting user, so every resolver-level access
 * check applies as for the UI, and it never hands secret values to the model.
 */
import { parse, Kind, type FieldNode, type SelectionSetNode } from "graphql";
import { z } from "zod";

import { ExuluTool } from "@SRC/exulu/tool";
import { runGraphqlAs } from "@SRC/graphql/in-process";

export const MAX_READ_CHARS = 40_000;

/**
 * Keys deleted from every result, at any depth. The first six are the brief's
 * list; apikey, temporary_token (users), verify_token and secrets
 * (agent_channels) are the other hidden or secret-holding fields in
 * core-schema.ts and schemas.ts.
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
]);

export type SidekickReadOutput =
  | { type: "sidekick_read"; data: unknown; truncated: boolean; result: string }
  | { type: "sidekick_error"; result: string };

const fieldsOf = (set: SelectionSetNode): FieldNode[] =>
  set.selections.filter((s): s is FieldNode => s.kind === Kind.FIELD);

/** Walks every selection set under `set`; returns an error message or undefined. */
const checkVariablesSelection = (set: SelectionSetNode): string | undefined => {
  const fields = fieldsOf(set);
  if (set.selections.some((s) => s.kind !== Kind.FIELD)) {
    return "Fragments are not allowed inside a variables selection; select the fields directly.";
  }
  const selectsValue = fields.some((f) => f.name.value === "value");
  const selectsEncrypted = fields.some((f) => f.name.value === "encrypted" && !f.alias);
  if (selectsValue && !selectsEncrypted) {
    return "Select `encrypted` beside `value` on variables, so secret values can be withheld.";
  }
  for (const f of fields) {
    if (f.selectionSet) {
      const nested = checkVariablesSelection(f.selectionSet);
      if (nested) return nested;
    }
  }
  return undefined;
};

const checkSelection = (set: SelectionSetNode): string | undefined => {
  for (const sel of set.selections) {
    if (sel.kind !== Kind.FIELD) continue;
    if (SECRET_KEYS.has(sel.name.value) && sel.alias) {
      return `Field ${sel.name.value} cannot be aliased.`;
    }
    if (sel.selectionSet) {
      if (sel.name.value.startsWith("variables")) {
        const err = checkVariablesSelection(sel.selectionSet);
        if (err) return err;
      }
      const err = checkSelection(sel.selectionSet);
      if (err) return err;
    }
  }
  return undefined;
};

export const assertQueryOnly = (source: string): { ok: true } | { ok: false; error: string } => {
  let doc;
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
  const selectionError = checkSelection(op.selectionSet);
  if (selectionError) return { ok: false, error: selectionError };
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

export const createSidekickReadTool = (deps: { run?: typeof runGraphqlAs } = {}): ExuluTool => {
  const run = deps.run ?? runGraphqlAs;
  return new ExuluTool({
    id: "sidekick_read",
    name: "sidekick_read",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: false,
    description:
      "Read anything the current user may see on this instance by sending a GraphQL query. Queries only, nothing can be changed. Secret values are never returned. Large results may be truncated, so select only the fields you need and page through lists.",
    inputSchema: z.object({
      query: z.string().describe("A single GraphQL query document."),
      variables: z.record(z.string(), z.unknown()).optional().describe("Variables for the query."),
    }),
    execute: async (params: any): Promise<SidekickReadOutput> => {
      const { user } = params;
      if (!user?.id) return fail("Reading requires a signed-in user.");
      const checked = assertQueryOnly(String(params.query ?? ""));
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
