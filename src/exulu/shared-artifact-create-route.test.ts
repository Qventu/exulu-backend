/**
 * POST /shared-artifacts — a share may only point at an object the caller
 * uploaded (ownsObjectKey), so the content route can never be used to read a
 * project file or another user's file. Supertest, no Postgres.
 */
import express from "express";
import request from "./companion/test-server";

import { registerCreateShareRoute, type CreateShareRouteDeps } from "./shared-artifact-create-route";

function buildApp(over: Partial<CreateShareRouteDeps> = {}) {
  const inserts: Record<string, unknown>[] = [];
  const db = (_table: string) => ({
    where: (_cond: any) => ({ first: async () => undefined }),
    whereIn: (_col: string, ids: any[]) => ({
      select: async () => ids.map((id) => ({ name: id === 9 ? "external" : "sales" })),
    }),
    insert: (row: Record<string, unknown>) => {
      inserts.push(row);
      return { returning: async () => [{ id: 1, ...row }] };
    },
  });
  const deps: CreateShareRouteDeps = {
    authenticate: async (req) => {
      const id = req.headers["x-user"];
      if (!id) return { code: 401, message: "no auth" };
      return { user: { id: Number(id), super_admin: req.headers["x-super"] === "1" } as any };
    },
    getDb: async () => db as any,
    bucket: "bkt",
    s3prefix: "imp",
    handleRBACUpdate: jest.fn(async () => {}),
    ...over,
  };
  const app = express();
  app.use(express.json());
  registerCreateShareRoute(app, deps);
  return { app, inserts };
}

const body = (s3key: string) => ({ s3key, name: "my-share", auth_mode: "public" });

describe("Publishing an app with agent links", () => {
  const slot = { key: "review", agentId: "b866373e-37b4-4a80-b7ed-69046a33a4b9" };
  const input = { ...body("imp/user_7/report.html"), auth_mode: "regular", agent_slots: [slot] };

  it("persists normalized keys as JSON in the original insert", async () => {
    const { app, inserts } = buildApp();
    const res = await request(app).post("/shared-artifacts").set("x-user", "7")
      .send({ ...input, agent_slots: [{ ...slot, extra: true, key: " review " }] });
    expect(res.status).toBe(201);
    expect(inserts[0]?.agent_slots).toBe(JSON.stringify([slot]));
  });

  it.each([{ agent_slots: [{ ...slot, agentId: "broken" }] }, { agent_slots: [slot, slot] }, { auth_mode: "public" }, { s3key: "imp/user_7/file.pdf" }])(
    "rejects invalid or ineligible links before publishing", async (over) => {
      const { app, inserts } = buildApp();
      const res = await request(app).post("/shared-artifacts").set("x-user", "7").send({ ...input, ...over });
      expect(res.status).toBe(400);
      expect(inserts).toEqual([]);
    },
  );
});

describe("POST /shared-artifacts — ownership of the shared object", () => {
  it("creates a share for the caller's own upload (bucket and general prefix tolerated)", async () => {
    const { app, inserts } = buildApp();
    const res = await request(app).post("/shared-artifacts").set("x-user", "7").send(body("bkt/imp/user_7/abc-_EXULU_a.html"));
    expect(res.status).toBe(201);
    expect(inserts[0]).toMatchObject({ s3key: "imp/user_7/abc-_EXULU_a.html", created_by: 7 });
  });

  it("refuses another user's file with 403 and writes nothing", async () => {
    const { app, inserts } = buildApp();
    const res = await request(app).post("/shared-artifacts").set("x-user", "7").send(body("bkt/imp/user_8/abc-_EXULU_a.html"));
    expect(res.status).toBe(403);
    expect(inserts).toEqual([]);
  });

  it("refuses a project file with 403 and writes nothing", async () => {
    const { app, inserts } = buildApp();
    const res = await request(app).post("/shared-artifacts").set("x-user", "7").send(body("bkt/imp/projects/p1/files/x.pdf"));
    expect(res.status).toBe(403);
    expect(inserts).toEqual([]);
  });

  it("lets a super admin share any object (ownsObjectKey's bypass)", async () => {
    const { app } = buildApp();
    const res = await request(app)
      .post("/shared-artifacts")
      .set("x-user", "7")
      .set("x-super", "1")
      .send(body("bkt/imp/projects/p1/files/x.pdf"));
    expect(res.status).toBe(201);
  });

  it("still answers 401 unauthenticated and 400 on an invalid body", async () => {
    const { app } = buildApp();
    expect((await request(app).post("/shared-artifacts").send(body("bkt/imp/user_7/a.html"))).status).toBe(401);
    expect((await request(app).post("/shared-artifacts").set("x-user", "7").send({ name: "x" })).status).toBe(400);
  });
});

describe("POST /shared-artifacts — external_access", () => {
  const ok = "bkt/imp/user_7/a.html";
  it("refuses true on a password share with 400 and writes nothing", async () => {
    const { app, inserts } = buildApp();
    const res = await request(app).post("/shared-artifacts").set("x-user", "7").set("x-super", "1")
      .send({ s3key: ok, name: "s", auth_mode: "password", password: "pw", external_access: true });
    expect(res.status).toBe(400);
    expect(res.body.detail).toBe("External release requires a login share.");
    expect(inserts).toEqual([]);
  });
  const release = (teams: any[], extra: Record<string, unknown> = {}) => ({
    s3key: ok,
    name: "s",
    auth_mode: "regular",
    rights_mode: "teams",
    external_access: true,
    rbac: { teams },
    ...extra,
  });
  it("refuses a creator who is not a super admin with 403 and writes nothing", async () => {
    const { app, inserts } = buildApp();
    const res = await request(app).post("/shared-artifacts").set("x-user", "7")
      .send(release([{ id: 1, rights: "read" }]));
    expect(res.status).toBe(403);
    expect(res.body.detail).toBe("Only a super admin can release an artifact externally.");
    expect(inserts).toEqual([]);
  });
  it("lets a creator who is not a super admin create with external_access: false", async () => {
    const { app, inserts } = buildApp();
    const res = await request(app).post("/shared-artifacts").set("x-user", "7")
      .send({ s3key: ok, name: "s", auth_mode: "regular", external_access: false });
    expect(res.status).toBe(201);
    expect(inserts[0]).toMatchObject({ external_access: false });
  });
  it("refuses the team named external", async () => {
    const { app, inserts } = buildApp();
    const res = await request(app).post("/shared-artifacts").set("x-user", "7").set("x-super", "1")
      .send(release([{ id: 1, rights: "read" }, { id: 9, rights: "read" }]));
    expect(res.status).toBe(400);
    expect(inserts).toEqual([]);
  });
  it.each([
    ["rights_mode is not teams", release([{ id: 1, rights: "read" }], { rights_mode: "public" })],
    ["rights_mode is omitted (private)", release([{ id: 1, rights: "read" }], { rights_mode: undefined })],
    ["no team is granted", release([])],
    ["rbac is missing", release([], { rbac: undefined })],
  ])("refuses a release when %s", async (_n, b) => {
    const { app, inserts } = buildApp();
    const res = await request(app).post("/shared-artifacts").set("x-user", "7").set("x-super", "1").send(b);
    expect(res.status).toBe(400);
    expect(res.body.detail).toBe("External release requires the share to be granted to at least one team.");
    expect(inserts).toEqual([]);
  });
  it("stores the flag on a released login share, and false when omitted", async () => {
    const a = buildApp();
    const r1 = await request(a.app).post("/shared-artifacts").set("x-user", "7").set("x-super", "1")
      .send(release([{ id: 1, rights: "read" }]));
    expect(r1.status).toBe(201);
    expect(a.inserts[0]).toMatchObject({ external_access: true });
    const b = buildApp();
    await request(b.app).post("/shared-artifacts").set("x-user", "7").send(body(ok));
    expect(b.inserts[0]).toMatchObject({ external_access: false });
  });
});

describe("POST /shared-artifacts — library fields", () => {
  const own = "bkt/imp/user_7/abc-_EXULU_vorlage.xlsx";

  it("stores title, description, tags, collection and kind, and who created it", async () => {
    const { app, inserts } = buildApp();
    const res = await request(app).post("/shared-artifacts").set("x-user", "7").send({
      ...body(own),
      title: " Excel-Vorlage ",
      description: "Die Mappe, die der Export füllt.",
      tags: ["Pitch", "pitch", "Vorlage"],
      collection: "Pitch Matrix",
      kind: "template",
    });
    expect(res.status).toBe(201);
    expect(inserts[0]).toMatchObject({
      title: "Excel-Vorlage",
      description: "Die Mappe, die der Export füllt.",
      collection: "Pitch Matrix",
      kind: "template",
      updated_by: 7,
    });
    // jsonb is written as a string: a raw array would reach Postgres as an array literal.
    expect(inserts[0]!.tags).toBe(JSON.stringify(["pitch", "vorlage"]));
  });

  it("writes none of the fields when none is given", async () => {
    const { app, inserts } = buildApp();
    await request(app).post("/shared-artifacts").set("x-user", "7").send(body(own));
    for (const field of ["title", "description", "tags", "collection", "kind", "archived_at"]) {
      expect(inserts[0]).not.toHaveProperty(field);
    }
  });

  it("answers 400 on an invalid field and writes nothing", async () => {
    const { app, inserts } = buildApp();
    const res = await request(app).post("/shared-artifacts").set("x-user", "7").send({ ...body(own), kind: "app" });
    expect(res.status).toBe(400);
    expect(inserts).toEqual([]);
  });

  it("never creates a share archived", async () => {
    const { app, inserts } = buildApp();
    await request(app).post("/shared-artifacts").set("x-user", "7").send({ ...body(own), archived: true });
    expect(inserts[0]).not.toHaveProperty("archived_at");
  });
});

