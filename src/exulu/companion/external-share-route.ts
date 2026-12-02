/**
 * GET /shared-artifacts/:name/external — lets the frontend decide whether an
 * artifact exists on the companion host. Requires a VALID companion key and no
 * user. 204 only for an unexpired, regular-mode share released for external
 * access whose stored state still satisfies the release rule (rights_mode
 * "teams", at least one Team grant, none named `external`; the generic GraphQL
 * mutations do not enforce it); every other case, including a missing or wrong key, answers the same
 * 404 as an unknown name, so the route does not reveal that it exists.
 */
import type { Express, Request, Response } from "express";
import type { Knex } from "knex";

import {
  getSharedArtifactByName,
  isExpired,
  teamNamesByIds,
  validateExternalAccess,
} from "../shared-artifacts";
import { companionRequestState } from "./request";

export const SHARED_ARTIFACT_EXTERNAL_PATH = "/shared-artifacts/:name/external";

export type ExternalShareRouteDeps = {
  getDb: () => Promise<Knex>;
  env?: NodeJS.ProcessEnv;
};

export function registerExternalShareRoute(app: Express, deps: ExternalShareRouteDeps): void {
  app.get(SHARED_ARTIFACT_EXTERNAL_PATH, async (req: Request, res: Response) => {
    const notFound = () => res.status(404).json({ detail: "Not found." });
    try {
      if (companionRequestState(req.headers, deps.env ?? process.env) !== "valid") {
        notFound();
        return;
      }
      const db = await deps.getDb();
      const row = await getSharedArtifactByName(db, req.params.name ?? "");
      if (
        !row ||
        isExpired(row.expires_at, new Date()) ||
        row.auth_mode !== "regular" ||
        row.external_access !== true
      ) {
        notFound();
        return;
      }
      const grants: { team_id: string }[] = await db("rbac")
        .where({ entity: "shared_artifact", target_resource_id: row.id, access_type: "Team" })
        .select("team_id");
      const teams = await teamNamesByIds(db, grants.map((g) => g.team_id));
      if (
        validateExternalAccess({
          external_access: true,
          auth_mode: row.auth_mode,
          rights_mode: row.rights_mode,
          teams,
        }) !== null
      ) {
        notFound();
        return;
      }
      res.status(204).end();
    } catch (e) {
      console.error("[EXULU] companion external check failed", e);
      notFound();
    }
  });
}
