/**
 * GET /shared-artifacts/overview and the version routes. Supertest against an
 * in-memory stand-in for knex, no Postgres — the registrar pattern of
 * shared-artifact-create-route.test.ts.
 */
import express from "express";
import request from "./companion/test-server";

import { registerArtifactLibraryRoutes, type ArtifactLibraryRouteDeps } from "./artifact-library-routes";

type Row = Record<string, any>;

const NOW = new Date("2026-12-01T10:00:00.000Z");

/** Just enough of knex for these routes: where/whereIn/orderBy/limit/select/first/update().returning(). */
function fakeDb(tables: Record<string, Row[]>) {
  const updates: { table: string; id: unknown; patch: Row }[] = [];
  const db = (table: string) => {
    let rows = [...(tables[table] ?? [])];
    const q: any = {
      where: (cond: Row) => { rows = rows.filter((r) => Object.entries(cond).every(([k, v]) => r[k] === v)); return q; },
      whereRaw: (sql: string, [json]: string[]) => {
        expect(sql).toBe("agent_slots @> ?::jsonb");
        const [{ agentId }] = JSON.parse(json!);
        rows = rows.filter((r) => Array.isArray(r.agent_slots) && r.agent_slots.some((s: Row) => s.agentId === agentId));
        return q;
      },
      whereIn: (col: string, values: unknown[]) => { rows = rows.filter((r) => values.map(String).includes(String(r[col]))); return q; },
      orderBy: () => q,
      limit: () => q,
      first: async () => rows[0],
      select: async () => rows,
      update: (patch: Row) => ({
        returning: async () => {
          const out: Row[] = [];
          for (const row of rows) {
            Object.assign(row, patch);
            updates.push({ table, id: row.id, patch });
            out.push(row);
          }
          return out;
        },
      }),
      onlyOwn: (userId: number) => { rows = rows.filter((r) => r.rights_mode === "public" || r.created_by === userId); return q; },
    };
    return q;
  };
  return { db, updates };
}

function buildApp(tables: Record<string, Row[]>, over: Partial<ArtifactLibraryRouteDeps> = {}) {
  const { db, updates } = fakeDb(tables);
  const getBytes = jest.fn(async (key: string) => Buffer.from(`bytes of ${key}`));
  const deps: ArtifactLibraryRouteDeps = {
    authenticate: async (req) => {
      const id = req.headers["x-user"];
      if (!id) return { code: 401, message: "no auth" };
      return { user: { id: Number(id), role: { agents: "read" }, super_admin: req.headers["x-super"] === "1" } as any };
    },
    getDb: async () => db as any,
    visibleTo: (query: any, user) => (user.super_admin ? query : query.onlyOwn(user.id)),
    agentsVisibleTo: (query: any, user) => (user.super_admin ? query : query.onlyOwn(user.id)),
    getBytes,
    now: () => NOW,
    ...over,
  };
  const app = express();
  app.use(express.json());
  registerArtifactLibraryRoutes(app, deps);
  return { app, updates, getBytes };
}

const share = (over: Row = {}): Row => ({
  id: "a1",
  name: "pitch-vorlage-excel",
  s3key: "imp/user_7/u3-_EXULU_vorlage.xlsx",
  content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  auth_mode: "regular",
  rights_mode: "private",
  created_by: 7,
  createdAt: new Date("2026-11-01T00:00:00.000Z"),
  updatedAt: new Date("2026-11-30T00:00:00.000Z"),
  ...over,
});

const USERS = [
  { id: 7, firstname: "Vera", lastname: "M.", name: "vera", email: "vera@example.com" },
  { id: 8, firstname: "Tom", lastname: "K.", name: "tom", email: "tom@example.com" },
];

describe("GET /shared-artifacts/linked", () => {
  const agentId = "cc0cdab1-3139-4efe-a1c3-02d720052878";
  const url = "/shared-artifacts/linked?agentId=" + agentId;
  const agent = { id: agentId, active: true, created_by: 7 };
  const appRow = share({
    name: "pipeline", title: "Sales pipeline", s3key: "user_7/app.HTML", archived_at: null,
    agent_slots: [{ agentId, key: "sales" }, { agentId: "other", key: "secret" }, { agentId, key: "review" }],
  });

  it("requires authentication and a valid id", async () => {
    const { app } = buildApp({});
    expect((await request(app).get(url)).status).toBe(401);
    expect((await request(app).get("/shared-artifacts/linked?agentId=x").set("x-user", "7")).status).toBe(400);
  });

  it("does not run the agent query without role access", async () => {
    const agentsVisibleTo = jest.fn();
    const { app } = buildApp({}, { authenticate: async () => ({ user: { id: 7 } as any }), agentsVisibleTo });
    expect((await request(app).get(url)).body).toEqual({ items: [] });
    expect(agentsVisibleTo).not.toHaveBeenCalled();
  });

  it.each([null, { ...agent, active: false }, { ...agent, created_by: 8 }])(
    "does not list apps for a missing, inactive or inaccessible agent", async (row) => {
      const { app } = buildApp({ agents: row ? [row] : [], shared_artifacts: [appRow] });
      expect((await request(app).get(url).set("x-user", "7")).body).toEqual({ items: [] });
    },
  );

  it("returns each accessible live login app once with just this agent's keys", async () => {
    const { app } = buildApp({
      agents: [agent],
      shared_artifacts: [
        appRow, { ...appRow, created_by: 8 }, { ...appRow, archived_at: NOW },
        { ...appRow, expires_at: NOW }, { ...appRow, auth_mode: "password" },
        { ...appRow, auth_mode: "public" }, { ...appRow, s3key: "report.pdf" },
        { ...appRow, agent_slots: [{ agentId: "other", key: "sales" }] },
        { ...appRow, agent_slots: {} }, { ...appRow, agent_slots: [{ agentId }] },
      ],
    });
    const res = await request(app).get(url).set("x-user", "7");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.body.items).toEqual([
      { id: "a1", name: "pipeline", title: "Sales pipeline", description: null, keys: ["sales", "review"] },
    ]);
  });
});

describe("GET /shared-artifacts/overview", () => {
  it("answers 401 without a session", async () => {
    const { app } = buildApp({ shared_artifacts: [share()] });
    expect((await request(app).get("/shared-artifacts/overview")).status).toBe(401);
  });

  it("lists only what the caller may see", async () => {
    const { app } = buildApp({
      shared_artifacts: [share(), share({ id: "a2", name: "fremd", created_by: 8 }), share({ id: "a3", name: "offen", created_by: 8, rights_mode: "public", auth_mode: "public" })],
      users: USERS,
    });
    const res = await request(app).get("/shared-artifacts/overview").set("x-user", "7");
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: Row) => i.name).sort()).toEqual(["offen", "pitch-vorlage-excel"]);
  });

  it("reports a row from before the feature with empty library fields", async () => {
    const { app } = buildApp({ shared_artifacts: [share()], users: USERS });
    const [item] = (await request(app).get("/shared-artifacts/overview").set("x-user", "7")).body.items;
    expect(item).toMatchObject({
      title: null, description: null, tags: [], collection: null, kind: null, archived_at: null,
      last_opened_at: null, opens_30d: 0, version_count: 0, agent_slots: [], used_by: [],
      updated_by: null, can_manage: true,
      owner: { id: 7, name: "Vera M." },
      createdAt: "2026-11-01T00:00:00.000Z",
    });
  });

  it("resolves owner, last editor and slot agents by name, and never returns an email", async () => {
    const { app } = buildApp({
      shared_artifacts: [share({
        title: "Pitch Matrix – Excel-Vorlage", tags: JSON.stringify(["Pitch"]), collection: "Pitch Matrix", kind: "template",
        updated_by: 8, opens: { "2026-12-01": 2, "2026-11-20": 3, "2026-10-01": 40 },
        last_opened_at: new Date("2026-12-01T09:00:00.000Z"),
        agent_slots: [{ key: "pitch", agentId: "ag-1" }, { key: "weg", agentId: "ag-gone" }],
        used_by: [{ type: "tool", id: "mv_pitch_export_excel", name: "Excel export", at: "2026-12-01T08:00:00.000Z" }],
        versions: [{ s3key: "k-old", content_type: null, replaced_at: "2026-11-30T00:00:00.000Z", replaced_by: 8 }],
      })],
      users: USERS,
      agents: [{ id: "ag-1", name: "Pitch-Agent" }],
    });
    const res = await request(app).get("/shared-artifacts/overview").set("x-user", "7");
    const [item] = res.body.items;
    expect(item).toMatchObject({
      title: "Pitch Matrix – Excel-Vorlage", tags: ["pitch"], collection: "Pitch Matrix", kind: "template",
      opens_30d: 5, last_opened_at: "2026-12-01T09:00:00.000Z", version_count: 1,
      owner: { id: 7, name: "Vera M." }, updated_by: { id: 8, name: "Tom K." },
      agent_slots: [{ key: "pitch", agentId: "ag-1", agentName: "Pitch-Agent" }, { key: "weg", agentId: "ag-gone", agentName: null }],
      used_by: [{ type: "tool", id: "mv_pitch_export_excel", name: "Excel export" }],
    });
    expect(JSON.stringify(res.body)).not.toContain("@example.com");
    // The version's object key is not part of the list: /settings serves it to managers only.
    expect(JSON.stringify(res.body)).not.toContain("k-old");
  });

  it("does not report slots of a share that is not in regular mode", async () => {
    const { app } = buildApp({
      shared_artifacts: [share({ auth_mode: "public", rights_mode: "public", agent_slots: [{ key: "pitch", agentId: "ag-1" }] })],
      users: USERS, agents: [{ id: "ag-1", name: "Pitch-Agent" }],
    });
    const [item] = (await request(app).get("/shared-artifacts/overview").set("x-user", "9")).body.items;
    expect(item.agent_slots).toEqual([]);
    expect(item.can_manage).toBe(false);
  });
});

describe("POST /shared-artifacts/:name/versions/restore", () => {
  const versions = [
    { s3key: "imp/user_7/u2-_EXULU_vorlage.xlsx", content_type: "x/y", replaced_at: "2026-11-30T00:00:00.000Z", replaced_by: 7 },
    { s3key: "imp/user_7/u1-_EXULU_vorlage.xlsx", content_type: "x/y", replaced_at: "2026-11-29T00:00:00.000Z", replaced_by: 7 },
  ];
  const url = "/shared-artifacts/pitch-vorlage-excel/versions/restore";

  it("points the share back at the older file and keeps the replaced one as newest version", async () => {
    const { app, updates } = buildApp({ shared_artifacts: [share({ versions })] });
    const res = await request(app).post(url).set("x-user", "7").send({ s3key: "imp/user_7/u1-_EXULU_vorlage.xlsx" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: "pitch-vorlage-excel", s3key: "imp/user_7/u1-_EXULU_vorlage.xlsx", version_count: 2 });
    const patch = updates[0]!.patch;
    expect(patch).toMatchObject({ s3key: "imp/user_7/u1-_EXULU_vorlage.xlsx", updated_by: 7, updatedAt: NOW });
    // jsonb is written as a string (an array would become a Postgres array literal).
    expect(typeof patch.versions).toBe("string");
    expect(JSON.parse(patch.versions).map((v: Row) => v.s3key)).toEqual([
      "imp/user_7/u3-_EXULU_vorlage.xlsx", "imp/user_7/u2-_EXULU_vorlage.xlsx",
    ]);
  });

  it("refuses a key that was never this share's content, and writes nothing", async () => {
    const { app, updates } = buildApp({ shared_artifacts: [share({ versions })] });
    const res = await request(app).post(url).set("x-user", "7").send({ s3key: "imp/user_8/secret.pdf" });
    expect(res.status).toBe(404);
    expect(updates).toEqual([]);
  });

  it("is for managers only: 401, 403 for another user, 404 for an unknown share, 400 without a key", async () => {
    const tables = { shared_artifacts: [share({ versions })] };
    expect((await request(buildApp(tables).app).post(url).send({ s3key: "x" })).status).toBe(401);
    expect((await request(buildApp(tables).app).post(url).set("x-user", "8").send({ s3key: versions[0]!.s3key })).status).toBe(403);
    expect((await request(buildApp(tables).app).post("/shared-artifacts/nope/versions/restore").set("x-user", "7").send({ s3key: "x" })).status).toBe(404);
    expect((await request(buildApp(tables).app).post(url).set("x-user", "7").send({})).status).toBe(400);
    const admin = await request(buildApp(tables).app).post(url).set("x-user", "1").set("x-super", "1").send({ s3key: versions[0]!.s3key });
    expect(admin.status).toBe(200);
  });
});

describe("GET /shared-artifacts/:name/versions/content", () => {
  const versions = [
    { s3key: "imp/user_7/u2-_EXULU_vorlage.xlsx", content_type: "x/y", replaced_at: "2026-11-30T00:00:00.000Z", replaced_by: 7 },
    { s3key: "imp/user_7/u1-_EXULU_index.html", content_type: "text/html", replaced_at: "2026-11-29T00:00:00.000Z", replaced_by: 7 },
  ];
  const url = "/shared-artifacts/pitch-vorlage-excel/versions/content";

  it("serves an older file as a download under its own filename", async () => {
    const { app, getBytes } = buildApp({ shared_artifacts: [share({ versions })] });
    const res = await request(app).get(url).query({ s3key: versions[0]!.s3key }).set("x-user", "7");
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toBe('attachment; filename="vorlage.xlsx"');
    expect(res.headers["content-type"]).toContain("x/y");
    expect(getBytes).toHaveBeenCalledWith(versions[0]!.s3key);
  });

  it("never serves an older HTML file as a page", async () => {
    const { app } = buildApp({ shared_artifacts: [share({ versions })] });
    const res = await request(app).get(url).query({ s3key: versions[1]!.s3key }).set("x-user", "7");
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.headers["content-disposition"]).toContain("attachment");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("serves only keys from the version list, and only to managers", async () => {
    const tables = { shared_artifacts: [share({ versions })] };
    const stranger = buildApp(tables);
    expect((await request(stranger.app).get(url).query({ s3key: versions[0]!.s3key }).set("x-user", "8")).status).toBe(403);
    const owner = buildApp(tables);
    expect((await request(owner.app).get(url).query({ s3key: "imp/user_8/secret.pdf" }).set("x-user", "7")).status).toBe(404);
    expect((await request(owner.app).get(url).set("x-user", "7")).status).toBe(404);
    expect(owner.getBytes).not.toHaveBeenCalled();
  });

  it("says so when the file is gone from storage", async () => {
    const { app } = buildApp({ shared_artifacts: [share({ versions })] }, {
      getBytes: async () => { throw Object.assign(new Error("gone"), { name: "NoSuchKey" }); },
    });
    const res = await request(app).get(url).query({ s3key: versions[0]!.s3key }).set("x-user", "7");
    expect(res.status).toBe(404);
    expect(res.body.detail).toMatch(/no longer in storage/);
  });
});
