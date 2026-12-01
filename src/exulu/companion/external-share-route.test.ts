import express from "express";
import request from "./test-server";

import { registerExternalShareRoute } from "./external-share-route";
import { COMPANION_HEADER } from "./request";

const KEY = "k".repeat(32);
const FUTURE = new Date(Date.now() + 86_400_000).toISOString();
const PAST = new Date(Date.now() - 86_400_000).toISOString();

const rows: Record<string, any> = {
  released: { name: "released", auth_mode: "regular", external_access: true, expires_at: null },
  unflagged: { name: "unflagged", auth_mode: "regular", external_access: false, expires_at: null },
  expired: { name: "expired", auth_mode: "regular", external_access: true, expires_at: PAST },
  future: { name: "future", auth_mode: "regular", external_access: true, expires_at: FUTURE },
  pw: { name: "pw", auth_mode: "password", external_access: true, expires_at: null },
};

const app = () => {
  const db = (_t: string) => ({ where: (c: any) => ({ first: async () => rows[c.name] }) });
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

  it.each(["unflagged", "expired", "pw", "nope"])("404 identical to an unknown name for %s", async (name) => {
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
