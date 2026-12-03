import express from "express";
import request from "./test-server";

import { registerCompanionStatusRoutes } from "./status-routes";
import { createCompanionStatusCache } from "./status";

const KEY = "k".repeat(32);
const env = { EXULU_COMPANION_HOST: "companion.example.com", EXULU_COMPANION_KEY: KEY } as NodeJS.ProcessEnv;
const okFetch = () =>
  jest.fn(async () => ({ status: 200, headers: { get: () => "application/json" }, json: async () => ({ version: "1.0", upstream: true }) }) as any);

const tables: Record<string, any[]> = {
  shared_artifacts: [
    { id: "s1", name: "alpha", external_access: true },
    { id: "s2", name: "beta", external_access: false },
    { id: "s3", name: "gamma", external_access: true },
  ],
  rbac: [
    { entity: "shared_artifact", target_resource_id: "s1", access_type: "Team", team_id: "t1" },
    { entity: "shared_artifact", target_resource_id: "s1", access_type: "User", user_id: 5 },
    { entity: "shared_artifact", target_resource_id: "s2", access_type: "Team", team_id: "t2" },
  ],
  teams: [{ id: "t1", name: "Partners" }, { id: "t2", name: "Other" }],
  users: [
    { id: 1, team: "t1", type: "external" },
    { id: 2, team: "t1", type: "external" },
    { id: 3, team: "t1", type: "internal" },
    { id: 4, team: "t2", type: "external" },
  ],
};
const matches = (row: any, c: any) => Object.entries(c).every(([k, v]) => row[k] === v);
const db: any = (t: string) => {
  let rows = tables[t] ?? [];
  const q: any = {
    where: (c: any) => { rows = rows.filter((r) => matches(r, c)); return q; },
    whereIn: (col: string, vals: any[]) => { rows = rows.filter((r) => vals.includes(r[col])); return q; },
    select: async () => rows,
    then: (res: any, rej: any) => Promise.resolve(rows).then(res, rej),
  };
  return q;
};

const build = (user: any, fetchImpl = okFetch()) => {
  const app = express();
  const status = createCompanionStatusCache({ env, fetch: fetchImpl as any, now: () => new Date() });
  registerCompanionStatusRoutes(app, {
    authenticate: async () => (user ? { user } : { code: 401, message: "no" }),
    getDb: async () => db,
    status,
  });
  return { app, fetchImpl };
};

describe("companion status routes", () => {
  it("401 unauthenticated, 403 non-admin on both routes", async () => {
    for (const path of ["/companion/status", "/companion/released"]) {
      expect((await request(build(null).app).get(path)).status).toBe(401);
      expect((await request(build({ id: 1, super_admin: false }).app).get(path)).status).toBe(403);
    }
  });

  it("returns the status, never containing the key", async () => {
    const res = await request(build({ id: 1, super_admin: true }).app).get("/companion/status");
    expect(res.status).toBe(200);
    expect(res.body.state).toBe("connected");
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });

  it("reuses the result within 30 s; refresh=1 bypasses", async () => {
    const { app, fetchImpl } = build({ id: 1, super_admin: true });
    await request(app).get("/companion/status");
    await request(app).get("/companion/status");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await request(app).get("/companion/status?refresh=1");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("lists only released shares with their teams and external user counts", async () => {
    const res = await request(build({ id: 1, super_admin: true }).app).get("/companion/released");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      items: [
        { name: "alpha", teams: [{ id: "t1", name: "Partners", users: 2 }] },
        { name: "gamma", teams: [] },
      ],
    });
  });

  it("500 with a fixed body and a logged error when the released listing fails", async () => {
    const err = jest.spyOn(console, "error").mockImplementation(() => {});
    const app = express();
    registerCompanionStatusRoutes(app, {
      authenticate: async () => ({ user: { id: 1, super_admin: true } }),
      getDb: async () => {
        throw new Error("db down");
      },
      status: createCompanionStatusCache({ env, fetch: okFetch() as any, now: () => new Date() }),
    });
    const res = await request(app).get("/companion/released");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ detail: "Failed to list released artifacts." });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});
