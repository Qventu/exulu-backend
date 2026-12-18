import type { Request, Response } from "express";
import { postgresClient } from "@SRC/postgres/client";
import { credentialStore } from "@SRC/exulu/auth/credential-store";
import { treatAsGuest } from "@SRC/exulu/public-surface";
import { loadApprovedHosts } from "@EE/invoke-skills/skill-actions/approvals";
import { requestValidators } from "@SRC/validators/requests";
import { connectorStore, waitsFor } from "./store";
import { connectorToolName } from "./turn-tools";
import { providerKeyOf } from "./types";

const DESCRIPTION_LIMIT = 500;

/**
 * GET /connectors: what an ordinary signed-in person may know about the connectors: names, reviewed tools
 * the agent can be offered, whether the person has their own connection. Nothing about the address, sign-in
 * or who set it up.
 */
export const handleConnectorList = async (req: Request, res: Response): Promise<void> => {
  const authResult = await requestValidators.authenticate(req);
  if (treatAsGuest(req, authResult.user)) {
    res.status(authResult.code ?? 401).json({ ok: false, error: "authentication required" });
    return;
  }
  const userId = authResult.user!.id as number;
  const { db } = await postgresClient();
  const [connectors, approved, stored] = await Promise.all([
    connectorStore.list(db),
    loadApprovedHosts(db),
    credentialStore.listByUser(userId),
  ]);
  const approvedNames = approved.map((h) => h.host);
  const connectedProviders = new Set(stored.map((s) => s.provider));
  res.status(200).json({
    ok: true,
    connectors: connectors.map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description,
      ready: waitsFor(c, approvedNames).length === 0,
      connected: connectedProviders.has(providerKeyOf(c.id)),
      tools: Object.entries(c.tools)
        .filter(([, t]) => t.enabled && !t.changed)
        .map(([name, t]) => ({
          toolName: connectorToolName(c.name, name),
          name,
          description: t.description.slice(0, DESCRIPTION_LIMIT),
          changesData: t.changesData,
        })),
    })),
  });
};
