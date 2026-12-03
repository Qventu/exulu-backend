/**
 * Super-admin endpoints for the companion server: whether it is connected
 * (GET /companion/status) and which shares are released externally
 * (GET /companion/released). Neither response contains the key.
 */
import type { Express, Request, Response } from "express";
import type { Knex } from "knex";

import { cachedCompanionStatus } from "./status";
import type { CompanionStatus } from "./status";

export type CompanionStatusRouteDeps = {
  authenticate: (req: Request) => Promise<{ user?: any; code?: number; message?: string }>;
  getDb: () => Promise<Knex>;
  status?: { get: (refresh?: boolean) => Promise<CompanionStatus> };
};

export function registerCompanionStatusRoutes(app: Express, deps: CompanionStatusRouteDeps): void {
  const status = deps.status ?? cachedCompanionStatus;

  const requireSuperAdmin = async (req: Request, res: Response): Promise<boolean> => {
    const auth = await deps.authenticate(req);
    if (!auth.user?.id) {
      res.status(auth.code ?? 401).json({ detail: auth.message });
      return false;
    }
    if (auth.user.super_admin !== true) {
      res.status(403).json({ detail: "Only a super admin can view the companion server." });
      return false;
    }
    return true;
  };

  app.get("/companion/status", async (req: Request, res: Response) => {
    if (!(await requireSuperAdmin(req, res))) return;
    res.json(await status.get(req.query.refresh === "1"));
  });

  app.get("/companion/released", async (req: Request, res: Response) => {
    if (!(await requireSuperAdmin(req, res))) return;
    try {
      const db = await deps.getDb();
      const shares: { id: string; name: string }[] = await db("shared_artifacts")
        .where({ external_access: true })
        .select("id", "name");
      const grants: { target_resource_id: string; team_id: string }[] = shares.length
        ? await db("rbac")
            .where({ entity: "shared_artifact", access_type: "Team" })
            .whereIn("target_resource_id", shares.map((s) => s.id))
            .select("target_resource_id", "team_id")
        : [];
      const teamIds = [...new Set(grants.map((g) => g.team_id).filter(Boolean))];
      const teams: { id: string; name: string }[] = teamIds.length
        ? await db("teams").whereIn("id", teamIds).select("id", "name")
        : [];
      const users: { team: string }[] = teamIds.length
        ? await db("users").where({ type: "external" }).whereIn("team", teamIds).select("team")
        : [];
      const counts = new Map<string, number>();
      for (const u of users) counts.set(u.team, (counts.get(u.team) ?? 0) + 1);
      const teamName = new Map(teams.map((t) => [t.id, t.name]));

      res.json({
        items: shares.map((s) => ({
          name: s.name,
          teams: [...new Set(grants.filter((g) => g.target_resource_id === s.id).map((g) => g.team_id))]
            .filter((id) => teamName.has(id))
            .map((id) => ({ id, name: teamName.get(id) as string, users: counts.get(id) ?? 0 })),
        })),
      });
    } catch (e) {
      console.error("[EXULU] companion released listing failed", e);
      res.status(500).json({ detail: "Failed to list released artifacts." });
    }
  });
}
