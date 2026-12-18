/**
 * The secure side of sidekick_request_secret: a person types an API key into
 * an approval card, the card posts it to POST /sidekick/secret, and this file
 * stores it as an encrypted variable and writes a receipt on the session. The
 * key never passes through the language model: the tool input has no field
 * for it and the tool result only names the variable.
 *
 * Nothing here logs, returns or throws the value or the request body.
 */
import type { Request, Response } from "express";
import { z } from "zod";

import type { User } from "@EXULU_TYPES/models/user";
import { encrypt } from "@SRC/exulu/auth/credential-store";
import { isPendingApprovalToolPart } from "@SRC/exulu/auto-decline-stale-approvals";
import { sameEntityId } from "@SRC/exulu/project-access";
import { canWriteVariables } from "@SRC/exulu/variable-rights";
import { postgresClient } from "@SRC/postgres/client";
import { WEB_SEARCH_PROVIDERS, type WebSearchProviderId } from "@SRC/templates/tools/web-search/types";
import { requestValidators } from "@SRC/validators/requests";

import { canUseSidekick, isSidekickAgentId, isSidekickLicensed } from "./access";

export const SIDEKICK_SECRET_TOOL_NAME = "sidekick_request_secret";

/** Write: a super admin or a role with variables write. Read: write, or a role with variables read. */
export { canWriteVariables };
export const canReadVariables = (user?: User): boolean =>
  canWriteVariables(user) || user?.role?.variables === "read";

export const VARIABLE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{1,99}$/;

export type SecretReceipt = { variable: string; provider?: WebSearchProviderId; at: string };
export type SecretRequestBody = {
  session: string;
  toolCallId: string;
  name: string;
  value?: string;
  existing?: boolean;
  replace?: boolean;
  provider?: WebSearchProviderId;
};
type SecretStoreError = "invalid" | "no_access" | "not_pending" | "exists" | "unknown_variable";
export type SecretStoreResult =
  | { status: 200; body: { ok: true; variable: string } }
  | { status: 400 | 403 | 404 | 409; body: { ok: false; error: SecretStoreError } };

const RECEIPTS_KEY = "sidekick_secrets";
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const bodySchema = z
  .object({
    session: z.string().regex(UUID),
    toolCallId: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    value: z.string().min(1).max(10_000).optional(),
    existing: z.boolean().optional(),
    replace: z.boolean().optional(),
    provider: z.enum(WEB_SEARCH_PROVIDERS).optional(),
  })
  .strict()
  .refine((b) => (b.value !== undefined) !== (b.existing === true), { message: "invalid" })
  .refine((b) => b.value === undefined || VARIABLE_NAME_PATTERN.test(b.name), { message: "invalid" });

const fail = (status: 400 | 403 | 404 | 409, error: SecretStoreError): SecretStoreResult => ({
  status,
  body: { ok: false, error },
});

const NOT_PENDING = fail(404, "not_pending");

const parseJson = (value: unknown): any => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

const isSecretToolPart = (part: any): boolean =>
  part?.type === `tool-${SIDEKICK_SECRET_TOOL_NAME}` ||
  (part?.type === "dynamic-tool" && part?.toolName === SIDEKICK_SECRET_TOOL_NAME);

/** Whether the newest part with this call id is this tool's call, still waiting for approval. */
const isPendingSecretCall = (rows: { content: unknown }[], toolCallId: string): boolean => {
  let found: any;
  for (const row of rows) {
    const parts = parseJson(row.content)?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) if (part?.toolCallId === toolCallId) found = part;
  }
  return found !== undefined && isSecretToolPart(found) && isPendingApprovalToolPart(found);
};

const receiptsOf = (metadata: unknown): Record<string, SecretReceipt> => {
  const receipts = parseJson(metadata)?.[RECEIPTS_KEY];
  return receipts && typeof receipts === "object" ? receipts : {};
};

/**
 * Stores the key (or records the choice of an existing variable) and writes
 * the receipt. One transaction with the session row locked (read-modify-write
 * of metadata), so two cards in one session cannot lose each other's receipt
 * and other metadata keys are kept. Throws a generic error that carries
 * neither the value nor the cause.
 */
export const storeSidekickSecret = async (
  db: any,
  user: User,
  raw: unknown,
  encryptValue: (value: string) => string = encrypt,
): Promise<SecretStoreResult> => {
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) return fail(400, "invalid");
  const body = parsed.data;

  if (!isSidekickLicensed() || !canUseSidekick(user)) return fail(403, "no_access");
  if (!(body.existing === true ? canReadVariables(user) : canWriteVariables(user))) return fail(403, "no_access");

  try {
    return await db.transaction(async (trx: any): Promise<SecretStoreResult> => {
      const session = await trx.from("agent_sessions").where({ id: body.session }).forUpdate().first();
      if (!session || !sameEntityId(session.user, user.id) || !isSidekickAgentId(session.agent)) return NOT_PENDING;

      const rows = await trx
        .from("agent_messages")
        .where({ session: body.session })
        .orderBy([{ column: "createdAt", order: "asc" }, { column: "id", order: "asc" }])
        .select("content");
      if (!isPendingSecretCall(rows, body.toolCallId)) return NOT_PENDING;

      const current = await trx.from("variables").where({ name: body.name }).first();
      if (body.existing === true) {
        if (!current) return fail(404, "unknown_variable");
      } else if (current) {
        if (body.replace !== true) return fail(409, "exists");
        await trx
          .from("variables")
          .where({ name: body.name })
          .update({ value: encryptValue(body.value as string), encrypted: true, updatedAt: new Date() });
      } else {
        await trx
          .from("variables")
          .insert({ name: body.name, value: encryptValue(body.value as string), encrypted: true, allow_skill_access: false });
      }

      const receipt: SecretReceipt = {
        variable: body.name,
        ...(body.provider ? { provider: body.provider } : {}),
        at: new Date().toISOString(),
      };
      const metadata = parseJson(session.metadata);
      const base = metadata && typeof metadata === "object" ? metadata : {};
      await trx
        .from("agent_sessions")
        .where({ id: body.session })
        .update({ metadata: { ...base, [RECEIPTS_KEY]: { ...receiptsOf(base), [body.toolCallId]: receipt } } });

      return { status: 200, body: { ok: true, variable: body.name } };
    });
  } catch (error) {
    // A concurrent insert of the same name: the unique index answers.
    if ((error as { code?: string } | undefined)?.code === "23505") return fail(409, "exists");
    // Never forward the original: a driver error can carry the statement.
    throw new Error("The key could not be stored.");
  }
};

/**
 * Stores a value as an encrypted variable without a card (a client secret the server handed
 * out during automatic registration). Creates the variable or replaces its value. Throws a
 * generic error that carries neither the value nor the cause.
 */
export const storeVariableSecret = async (
  db: any,
  name: string,
  value: string,
  encryptValue: (value: string) => string = encrypt,
): Promise<void> => {
  if (!VARIABLE_NAME_PATTERN.test(name) || !value) throw new Error("The key could not be stored.");
  try {
    const encrypted = encryptValue(value);
    const exists = await db.from("variables").where({ name }).first();
    if (exists) await db.from("variables").where({ name }).update({ value: encrypted, encrypted: true, updatedAt: new Date() });
    else await db.from("variables").insert({ name, value: encrypted, encrypted: true, allow_skill_access: false });
  } catch {
    throw new Error("The key could not be stored.");
  }
};

/** The receipt a card left for this tool call, if any. */
export const readSecretReceipt = async (
  db: any,
  sessionId: string,
  toolCallId: string,
): Promise<SecretReceipt | undefined> => {
  const session = await db.from("agent_sessions").where({ id: sessionId }).first();
  const receipt = receiptsOf(session?.metadata)[toolCallId];
  return receipt && typeof receipt.variable === "string" ? receipt : undefined;
};

/** POST /sidekick/secret. Logs nothing from the body. */
export const handleSidekickSecret = async (req: Request, res: Response): Promise<void> => {
  const auth = await requestValidators.authenticate(req);
  if (!auth.user?.id) {
    res.status(401).json({ ok: false, error: "authentication required" });
    return;
  }
  try {
    const { db } = await postgresClient();
    const result = await storeSidekickSecret(db, auth.user, req.body);
    res.status(result.status).json(result.body);
  } catch {
    res.status(500).json({ ok: false, error: "failed" });
  }
};
