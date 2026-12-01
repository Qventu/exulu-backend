import { checkCompanion, createCompanionStatusCache } from "./status";
import { COMPANION_HEADER } from "./request";

const KEY = "k".repeat(32);
const env = { EXULU_COMPANION_HOST: "companion.example.com", EXULU_COMPANION_KEY: KEY } as NodeJS.ProcessEnv;
const now = () => new Date("2026-12-01T10:00:00.000Z");
const json = (status: number, body: unknown, type = "application/json") =>
  ({ status, ok: status >= 200 && status < 300, headers: { get: () => type }, json: async () => body }) as any;

const run = (fetchImpl: any, e: NodeJS.ProcessEnv = env) => checkCompanion({ env: e, fetch: fetchImpl, now });

describe("checkCompanion", () => {
  it.each([
    ["host missing", { EXULU_COMPANION_KEY: KEY }],
    ["key missing", { EXULU_COMPANION_HOST: "companion.example.com" }],
    ["host with scheme", { ...env, EXULU_COMPANION_HOST: "https://companion.example.com" }],
    ["host with path", { ...env, EXULU_COMPANION_HOST: "companion.example.com/x" }],
    ["host with whitespace", { ...env, EXULU_COMPANION_HOST: "companion.example.com " }],
  ])("not_configured when %s, without calling fetch", async (_n, e) => {
    const f = jest.fn();
    expect(await run(f, e as any)).toEqual({ state: "not_configured" });
    expect(f).not.toHaveBeenCalled();
  });

  it("connected on 200 with upstream true", async () => {
    const f = jest.fn(async () => json(200, { version: "1.0", upstream: true }));
    expect(await run(f)).toEqual({
      state: "connected", host: "companion.example.com", version: "1.0", checkedAt: "2026-12-01T10:00:00.000Z",
    });
  });

  it("no_tunnel on 200 with upstream false", async () => {
    const f = jest.fn(async () => json(200, { version: "1.0", upstream: false }));
    expect(await run(f)).toMatchObject({ state: "no_tunnel", version: "1.0" });
  });

  it("sends the key header to https://<host>/_companion/health, never following redirects", async () => {
    const f = jest.fn(async () => json(200, { version: "1.0", upstream: true }));
    await run(f);
    const [url, init] = f.mock.calls[0] as any[];
    expect(url).toBe("https://companion.example.com/_companion/health");
    expect(init.headers[COMPANION_HEADER]).toBe(KEY);
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeDefined();
  });

  it("accepts a host with a port", async () => {
    const f = jest.fn(async () => json(200, { version: "1.0", upstream: true }));
    await run(f, { ...env, EXULU_COMPANION_HOST: "companion.example.com:8443" });
    expect((f.mock.calls[0] as any[])[0]).toBe("https://companion.example.com:8443/_companion/health");
  });

  const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
  it.each([
    ["rejected promise", async () => { throw new Error("ECONNREFUSED"); }],
    ["abort after timeout", async () => { throw abort; }],
    ["404", async () => json(404, {})],
    ["302", async () => json(302, {})],
    ["200 text/html", async () => ({ ...json(200, null, "text/html"), json: async () => { throw new SyntaxError("x"); } })],
    ["200 empty object", async () => json(200, {})],
    ["200 wrong types", async () => json(200, { version: 1, upstream: "yes" })],
    ["200 null body", async () => json(200, null)],
  ])("unreachable on %s", async (_n, impl) => {
    expect(await run(jest.fn(impl))).toEqual({
      state: "unreachable", host: "companion.example.com", checkedAt: "2026-12-01T10:00:00.000Z",
    });
  });

  it("never contains the key in its result", async () => {
    // A real key is longer than the 32-character version limit (the shared
    // 32-char test KEY would itself be a valid version string).
    const longKey = "k".repeat(48);
    const f = jest.fn(async () => json(200, { version: longKey, upstream: true }));
    // a hostile companion echoing the key as its version is not relayed
    const result = await run(f, { ...env, EXULU_COMPANION_KEY: longKey });
    expect(result.state).toBe("unreachable");
    expect(JSON.stringify(result)).not.toContain(longKey);
  });

  it("accepts a normal version string", async () => {
    const f = jest.fn(async () => json(200, { version: "1.4.0-rc.1", upstream: true }));
    expect(await run(f)).toMatchObject({ state: "connected", version: "1.4.0-rc.1" });
  });
});

describe("createCompanionStatusCache", () => {
  it("reuses a result for 30 s, refetches afterwards and on refresh", async () => {
    let t = 0;
    const f = jest.fn(async () => json(200, { version: "1.0", upstream: true }));
    const cache = createCompanionStatusCache({ env, fetch: f as any, now: () => new Date(t) });
    await cache.get();
    t = 29_999;
    await cache.get();
    expect(f).toHaveBeenCalledTimes(1);
    await cache.get(true);
    expect(f).toHaveBeenCalledTimes(2);
    t = 29_999 + 30_000;
    await cache.get();
    expect(f).toHaveBeenCalledTimes(3);
  });
});
