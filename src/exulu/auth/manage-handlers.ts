import type { Request, Response } from "express";
import { credentialStore } from "./credential-store";
import { postgresClient } from "@SRC/postgres/client";
import { connectorIdOf } from "@EE/connectors/types";
import { connectorStore } from "@EE/connectors/store";
import { requestValidators } from "../../validators/requests";

/**
 * GET /credentials — the caller's stored tool credentials, metadata only
 * (spec 2026-07-22-tool-credentials-chat-ui §1.3). Values never leave the
 * store through this path. Auth-namespace response dialect: { ok, ... }.
 */
export const handleCredentialList = async (req: Request, res: Response): Promise<void> => {
  const authResult = await requestValidators.authenticate(req);
  if (!authResult.user?.id) {
    res.status(authResult.code ?? 401).json({ ok: false, error: "authentication required" });
    return;
  }
  const stored = await credentialStore.listByUser(authResult.user.id);
  const credentials: Array<(typeof stored)[number] & { label: string }> = [];
  for (const credential of stored) {
    const connectorId = connectorIdOf(credential.provider);
    if (!connectorId) {
      credentials.push({ ...credential, label: credential.provider });
      continue;
    }
    const { db } = await postgresClient();
    const connector = await connectorStore.get(db, connectorId);
    // A row whose connector no longer exists is left out.
    if (connector) credentials.push({ ...credential, label: connector.name });
  }
  res.status(200).json({ ok: true, credentials });
};

/**
 * DELETE /credentials/:provider — revoke the caller's stored credentials for
 * one provider. Idempotent: deleting an absent row still returns { ok: true }.
 * The session user is the only identity ever used (never client-supplied).
 */
export const handleCredentialDelete = async (req: Request, res: Response): Promise<void> => {
  const authResult = await requestValidators.authenticate(req);
  if (!authResult.user?.id) {
    res.status(authResult.code ?? 401).json({ ok: false, error: "authentication required" });
    return;
  }
  const provider = req.params.provider;
  if (!provider) {
    res.status(400).json({ ok: false, error: "provider is required" });
    return;
  }
  await credentialStore.delete(provider, authResult.user.id);
  res.status(200).json({ ok: true });
};
