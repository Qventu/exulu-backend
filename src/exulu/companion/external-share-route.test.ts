import express from "express";
import request from "./test-server";

import { registerExternalShareRoute } from "./external-share-route";
import { COMPANION_HEADER } from "./request";

const KEY = "k".repeat(32);
const FUTURE = new Date(Date.now() + 86_400_000).toISOString();
const PAST = new Date(Date.now() - 86_400_000).toISOString();

const base = { auth_mode: "regular", external_access: true, rights_mode: "teams", expires_at: null };
const rows: Record<string, any> = {
  released: { ...base, id: "s-released", name: "released" },
  unflagged: { ...base, id: "s-unflagged", name: "unflagged", external_access: false },
  expired: { ...base, id: "s-expired", name: "expired", expires_at: PAST },
  future: { ...base, id: "s-future", name: "future", expires_at: FUTURE },
  pw: { ...base, id: "s-pw", name: "pw", auth_mode: "password" },
  pub: { ...base, id: "s-pub", name: "pub", rights_mode: "public" },
  noteam: { ...base, id: "s-noteam", name: "noteam" },
  useronly: { ...base, id: "s-useronly", name: "useronly" },
  guests: { ...base, id: "s-guests", name: "guests" },
};
const grants: Record<string, { access_type: string; team_id?: string; user_id?: number }[]> = {
  "s-released": [{ access_type: "Team", team_id: "t-sales" }],
  "s-future": [{ access_type: "Team", team_id: "t-sales" }],
  "s-pub": [{ access_type: "Team", team_id: "t-sales" }],
  "s-useronly": [{ access_type: "User", user_id: 1 }],
  "s-guests": [
    { access_type: "Team", team_id: "t-sales" },
    { access_type: "Team", team_id: "t-ext" },
  ],
};
const teams: Record<string, string> = { "t-sales": "Sales", "t-ext": "External " };

const app = () => {
  const db = (t: string) => {
    if (t === "rbac")
      return {
        where: (c: any) => ({
          select: async () =>
            (grants[c.target_resource_id] ?? []).filter((g) => g.access_type === c.access_type),
        }),
      };
    if (t === "teams")
      return {
        whereIn: (_col: string, ids: string[]) => ({
          select: async () => ids.filter((i) => teams[i]).map((i) => ({ name: teams[i] })),
        }),
      };
    return { where: (c: any) => ({ first: async () => rows[c.name] }) };
  };
  const a = express();
  registerExternalShareRoute(a, { getDb: async () => db as any, env: { EXULU_COMPANION_KEY: KEY } as any });
  return a;
};

describe("GET /shared-artifacts/:name/external", () => {
  it.each(["released", "future"])("204 for %s with a valid key", async (name) => {
    const res = await request(app()).get(`/shared-artifacts/${name}/external`).set(COMPANION_HEADER, KEY);
    expect(res.status).toBe(204);
  });

  const unknown = async () => (await request(app()).get("/shared-artifacts/nope/external").set(COMPANION_HEADER, KEY)).body;

  it.each(["unflagged", "expired", "pw", "pub", "noteam", "useronly", "guests", "nope"])("404 identical to an unknown name for %s", async (name) => {
    const res = await request(app()).get(`/shared-artifacts/${name}/external`).set(COMPANION_HEADER, KEY);
    expect(res.status).toBe(404);
    expect(res.body).toEqual(await unknown());
  });

  it("404 with a wrong key and with no key, even for a released share", async () => {
    const wrong = await request(app()).get("/shared-artifacts/released/external").set(COMPANION_HEADER, "x".repeat(32));
    const none = await request(app()).get("/shared-artifacts/released/external");
    expect(wrong.status).toBe(404);
    expect(none.status).toBe(404);
    expect(wrong.body).toEqual(await unknown());
    expect(none.body).toEqual(await unknown());
  });

  it("404 identical to every other refusal, and logs without the header, when the db fails", async () => {
    const err = jest.spyOn(console, "error").mockImplementation(() => {});
    const a = express();
    registerExternalShareRoute(a, {
      getDb: async () => {
        throw new Error("db down");
      },
      env: { EXULU_COMPANION_KEY: KEY } as any,
    });
    const res = await request(a).get("/shared-artifacts/released/external").set(COMPANION_HEADER, KEY);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ detail: "Not found." });
    expect(err).toHaveBeenCalledWith("[EXULU] companion external check failed", expect.any(Error));
    expect(JSON.stringify(err.mock.calls)).not.toContain(KEY);
    err.mockRestore();
  });
});
