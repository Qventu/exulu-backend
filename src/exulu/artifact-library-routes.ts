/**
 * Routes of the artifact library that are new with it (see artifact-library.ts
 * for the rules, and the PATCH/settings/content handlers in routes.ts for the
 * parts that grew onto existing routes):
 *
 *   GET  /shared-artifacts/linked?agentId=…       apps for this chat and viewer
 *   GET  /shared-artifacts/overview                  the list for the Artifacts screen
 *   POST /shared-artifacts/:name/versions/restore    make an older file current again
 *   GET  /shared-artifacts/:name/versions/content    download an older file
 *
 * Same registrar pattern as shared-artifact-create-route.ts: dependencies are
 * injected so the contract is testable with supertest and no Postgres.
 *
 * Why the list is a route and not the generated GraphQL query the screen used
 * before: it needs the owner's NAME (a non-admin may not read the users
 * table), the agents behind the slots, and the opens of the last 30 days —
 * three things that are joins or aggregates over hidden columns.
 */
import type { Express, Request, Response } from "express";
import type { Knex } from "knex";

import type { User } from "@EXULU_TYPES/models/user";
import { hasAgentsReadAccess } from "../graphql/utilities/access-control";

import {
  detailsOf,
  opensInLastDays,
  personRef,
  planRestore,
  readUsedBy,
  readVersions,
  userIdOf,
  versionFilename,
  type UserNameRow,
} from "./artifact-library";
import {
  canManageShare,
  contentHeadersFor,
  getSharedArtifactByName,
  isExpired,
  isHtmlKey,
  isAgentId,
  readAgentSlots,
} from "./shared-artifacts";

export const OVERVIEW_LIMIT = 1000;

export type ArtifactLibraryRouteDeps = {
  authenticate: (
    req: Request,
  ) => Promise<{ user?: User; error?: boolean; code?: number; message?: string }>;
  getDb: () => Promise<Knex>;
  /**
   * Narrows a `shared_artifacts` query to the rows `user` may see — the same
   * rule the generated GraphQL list applies (applyAccessControl).
   */
  visibleTo: (query: Knex.QueryBuilder, user: User) => Knex.QueryBuilder;
  agentsVisibleTo: (query: Knex.QueryBuilder, user: User) => Knex.QueryBuilder;
  getBytes: (s3key: string) => Promise<Buffer>;
  now?: () => Date;
};

const iso = (value: unknown): string | null => {
  if (!(value instanceof Date) && typeof value !== "string" && typeof value !== "number") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** The users behind a set of ids, for names. One query, no email selected. */
export const loadUserNames = async (db: Knex, ids: Iterable<number>): Promise<Map<number, UserNameRow>> => {
  const unique = [...new Set(ids)];
  const map = new Map<number, UserNameRow>();
  if (unique.length === 0) return map;
  const rows: UserNameRow[] = await db("users").whereIn("id", unique).select("id", "firstname", "lastname", "name");
  for (const row of rows) map.set(Number(row.id), row);
  return map;
};

const isNotFound = (e: any): boolean =>
  e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404;

export function registerArtifactLibraryRoutes(app: Express, deps: ArtifactLibraryRouteDeps): void {
  const now = () => deps.now?.() ?? new Date();

  // The chat header should not need the whole library (including usage, file
  // keys and unrelated agents), or miss links beyond the overview's row cap.
  app.get("/shared-artifacts/linked", async (req: Request, res: Response) => {
    const { user } = await deps.authenticate(req);
    if (!user?.id) {
      res.status(401).json({ detail: "Authentication required." });
      return;
    }
    const id = req.query.agentId;
    if (!isAgentId(id)) {
      res.status(400).json({ detail: "A valid agentId is required." });
      return;
    }
    res.setHeader("Cache-Control", "private, no-store");
    if (!hasAgentsReadAccess(user)) {
      res.json({ items: [] });
      return;
    }
    const db = await deps.getDb();
    const agentId = id.toLowerCase();
    const agent = await deps.agentsVisibleTo(db("agents"), user).where({ id: agentId, active: true }).first("id");
    if (!agent) {
      res.json({ items: [] });
      return;
    }

    const rows = await deps.visibleTo(db("shared_artifacts"), user)
      .where({ auth_mode: "regular", archived_at: null })
      .whereRaw("agent_slots @> ?::jsonb", [JSON.stringify([{ agentId }])])
      .orderBy("updatedAt", "desc")
      .select("id", "name", "title", "description", "agent_slots", "s3key", "expires_at");
    const at = now();
    const items: { id: string; name: string; title: string | null; description: string | null; keys: string[] }[] = [];
    for (const row of rows) {
      if (!isHtmlKey(row.s3key) || isExpired(row.expires_at, at)) continue;
      const keys = readAgentSlots(row.agent_slots)
        .filter((slot) => slot?.agentId === agentId && typeof slot.key === "string" && slot.key.trim())
        .map((slot) => slot.key);
      if (keys.length) {
        items.push({ id: row.id, name: row.name, title: row.title ?? null, description: row.description ?? null, keys });
      }
    }
    res.json({ items });
  });

  app.get("/shared-artifacts/overview", async (req: Request, res: Response) => {
    const auth = await deps.authenticate(req);
    if (!auth.user?.id) {
      res.status(401).json({ detail: "Authentication required." });
      return;
    }
    const user = auth.user;
    const db = await deps.getDb();
    const rows: Record<string, any>[] = await deps
      .visibleTo(db("shared_artifacts"), user)
      .orderBy("createdAt", "desc")
      .limit(OVERVIEW_LIMIT)
      .select("*");

    const userIds: number[] = [];
    const agentIds = new Set<string>();
    for (const row of rows) {
      for (const id of [userIdOf(row.created_by), userIdOf(row.updated_by)]) {
        if (id !== null) userIds.push(id);
      }
      // Slots only exist for readers on regular shares (see GET /panel): on a
      // public or password row they are stale and unreachable, so they are
      // not reported here either.
      if (row.auth_mode === "regular") {
        for (const slot of readAgentSlots(row.agent_slots)) agentIds.add(slot.agentId);
      }
    }
    const users = await loadUserNames(db, userIds);
    const agentNames = new Map<string, string>();
    if (agentIds.size > 0) {
      const agents: { id: string; name: string | null }[] = await db("agents")
        .whereIn("id", [...agentIds])
        .select("id", "name");
      for (const agent of agents) if (agent.name) agentNames.set(String(agent.id), agent.name);
    }

    const at = now();
    res.json({
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        ...detailsOf(row),
        archived_at: iso(row.archived_at),
        s3key: row.s3key,
        content_type: row.content_type ?? null,
        auth_mode: row.auth_mode,
        rights_mode: row.rights_mode ?? null,
        expires_at: iso(row.expires_at),
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
        last_opened_at: iso(row.last_opened_at),
        opens_30d: opensInLastDays(row.opens, at, 30),
        owner: personRef(row.created_by, users),
        updated_by: personRef(row.updated_by, users),
        can_manage: canManageShare(row as { created_by: number | null }, user),
        version_count: readVersions(row.versions).length,
        agent_slots:
          row.auth_mode === "regular"
            ? readAgentSlots(row.agent_slots).map((slot) => ({
                key: slot.key,
                agentId: slot.agentId,
                agentName: agentNames.get(slot.agentId) ?? null,
              }))
            : [],
        used_by: readUsedBy(row.used_by),
      })),
    });
  });

  /** 401/404/403 in that order; returns the row a manager may act on. */
  const managedRow = async (req: Request, res: Response) => {
    const auth = await deps.authenticate(req);
    if (!auth.user?.id) {
      res.status(401).json({ detail: "Authentication required." });
      return null;
    }
    const db = await deps.getDb();
    const row = await getSharedArtifactByName(db, req.params.name ?? "");
    if (!row) {
      res.status(404).json({ detail: "Not found." });
      return null;
    }
    if (!canManageShare(row, auth.user)) {
      res.status(403).json({ detail: "You can only manage your own share links." });
      return null;
    }
    return { db, row, user: auth.user };
  };

  app.post("/shared-artifacts/:name/versions/restore", async (req: Request, res: Response) => {
    const ctx = await managedRow(req, res);
    if (!ctx) return;
    const s3key = (req.body ?? {}).s3key;
    if (typeof s3key !== "string" || !s3key) {
      res.status(400).json({ detail: "s3key is required." });
      return;
    }
    const at = now();
    const plan = planRestore(ctx.row, s3key, userIdOf(ctx.user.id), at);
    if (!plan) {
      // Also the answer for the CURRENT key: there is nothing to restore, and
      // a share is only ever pointed back at a file that was its own content.
      res.status(404).json({ detail: "That version does not exist." });
      return;
    }
    const [updated] = await ctx.db("shared_artifacts")
      .where({ id: ctx.row.id })
      .update({
        s3key: plan.s3key,
        content_type: plan.content_type,
        // jsonb: stringified at the db boundary, see the PATCH route on agent_slots.
        versions: JSON.stringify(plan.versions),
        updated_by: userIdOf(ctx.user.id),
        updatedAt: at,
      })
      .returning("*");
    res.json({
      name: updated.name,
      s3key: updated.s3key,
      content_type: updated.content_type ?? null,
      version_count: readVersions(updated.versions).length,
    });
  });

  app.get("/shared-artifacts/:name/versions/content", async (req: Request, res: Response) => {
    const ctx = await managedRow(req, res);
    if (!ctx) return;
    const s3key = req.query.s3key;
    const version =
      typeof s3key === "string" ? readVersions(ctx.row.versions).find((v) => v.s3key === s3key) : undefined;
    if (!version) {
      res.status(404).json({ detail: "That version does not exist." });
      return;
    }
    let bytes: Buffer;
    try {
      bytes = await deps.getBytes(version.s3key);
    } catch (e: any) {
      if (isNotFound(e)) {
        res.status(404).json({ detail: "The file of that version is no longer in storage." });
        return;
      }
      console.error("[EXULU] artifact version read failed", e);
      res.status(500).json({ detail: "Failed to read that version." });
      return;
    }
    const filename = versionFilename(version);
    // Always an attachment, HTML included: an older version is something to
    // inspect or keep, never a page to run in the instance's origin.
    const headers = contentHeadersFor("download.bin", version.content_type, filename);
    res.setHeader("Content-Type", /\.html?$/i.test(version.s3key) ? "text/plain; charset=utf-8" : headers.contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", `attachment; filename="${filename.replace(/"/g, "")}"`);
    res.send(bytes);
  });
}
