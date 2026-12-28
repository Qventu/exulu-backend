import type { Request, Response } from "express";
import { postgresClient } from "@SRC/postgres/client";
import { credentialStore } from "@SRC/exulu/auth/credential-store";
import { treatAsGuest } from "@SRC/exulu/public-surface";
import { loadApprovedHosts } from "@EE/invoke-skills/skill-actions/approvals";
import { requestValidators } from "@SRC/validators/requests";
import { reviewList } from "./review-list";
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
    connectors: connectors.map((c) => {
      const waits = waitsFor(c, approvedNames);
      return {
        id: c.id,
        name: c.name,
        description: c.description,
        ready: waits.length === 0,
        // The setup steps still open, by name only (address, app_details, first_sign_in, review): the Sidekick's
        // start screen tells a super admin that a connector waits for them.
        waitsFor: waits,
        connected: connectedProviders.has(providerKeyOf(c.id)),
        tools: Object.entries(c.tools)
          .filter(([, t]) => t.enabled && !t.changed)
          .map(([name, t]) => ({
            toolName: connectorToolName(c.name, name),
            name,
            description: t.description.slice(0, DESCRIPTION_LIMIT),
            changesData: t.changesData,
          })),
      };
    }),
  });
};

/**
 * GET /connectors/review-list?connector=<name>: the tools of a connector's stored snapshot in the form the
 * review card shows (and the agent is later offered), each with its state, saved setting and fingerprint.
 * Super admins only: they are the ones who review. The card loads this itself, so the list never has to
 * pass through the model, however many tools the server offers.
 */
export const handleConnectorReviewList = async (req: Request, res: Response): Promise<void> => {
  const authResult = await requestValidators.authenticate(req);
  if (treatAsGuest(req, authResult.user)) {
    res.status(authResult.code ?? 401).json({ ok: false, error: "authentication required" });
    return;
  }
  if (authResult.user?.super_admin !== true) {
    res.status(403).json({ ok: false, error: "only a super admin can review a connector's tools" });
    return;
  }
  const name = typeof req.query.connector === "string" ? req.query.connector.trim() : "";
  if (!name || name.length > 200) {
    res.status(400).json({ ok: false, error: "connector is required" });
    return;
  }
  const { db } = await postgresClient();
  const connector = await connectorStore.get(db, name);
  if (!connector) {
    res.status(404).json({ ok: false, error: "connector not found" });
    return;
  }
  const snapshot = connector.snapshot;
  res.status(200).json({
    ok: true,
    connector: { id: connector.id, name: connector.name },
    /** When the list was read from the server; null when no list was stored yet. */
    storedAt: snapshot?.at ?? null,
    /** Whether the list was read with this person's own account. Never who else it was. */
    own: snapshot ? snapshot.by === String(authResult.user.id) : false,
    tools: snapshot ? reviewList(connector, snapshot.tools) : [],
  });
};
