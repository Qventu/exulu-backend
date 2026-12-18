import { asKeyIdentity, asStoredIdentity } from "./key-identity";

it("forces super_admin to false, whatever is stored", () => {
  for (const stored of [true, "true", 1, null, undefined, false]) {
    expect(asKeyIdentity({ id: 7, type: "api", super_admin: stored }).super_admin).toBe(false);
  }
});

it("keeps every other field and does not mutate the row", () => {
  const row = { id: 7, type: "api", super_admin: true, role: "r1", scope_mode: "admin" };
  expect(asKeyIdentity(row)).toEqual({ ...row, super_admin: false });
  expect(row.super_admin).toBe(true);
});

it("is the last thing the api-key branch of auth.ts does to the user", () => {
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "auth.ts"), "utf8");
  const keyBranch = src.slice(src.indexOf("if (apikey)"));
  expect(keyBranch).toMatch(/user:\s*asKeyIdentity\(user\)/);
});

describe("asStoredIdentity", () => {
  it("demotes a key row stored as super admin", () => {
    const row = { id: 7, type: "api", super_admin: true, role: "r1" };
    expect(asStoredIdentity(row)).toEqual({ ...row, super_admin: false });
    expect(row.super_admin).toBe(true);
  });

  it("returns a person's row unchanged: a super-admin person stays one", () => {
    const person = { id: 1, type: "user", super_admin: true };
    expect(asStoredIdentity(person)).toBe(person);
    const untyped = { id: 2, super_admin: true };
    expect(asStoredIdentity(untyped)).toBe(untyped);
  });

  it("passes a missing row through", () => {
    expect(asStoredIdentity(undefined)).toBeUndefined();
    expect(asStoredIdentity(null)).toBeNull();
  });
});

/**
 * Sites that reload a users row and act as it, where a behavioural test would
 * need the whole worker: each must wrap the load in asStoredIdentity.
 */
describe("users rows reloaded to act as go through asStoredIdentity", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { readFileSync } = require("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require("node:path");
  const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");

  it("ee/workers.ts: routine/workflow and eval runs", () => {
    const loads = read("ee/workers.ts").match(/const user = .*from\("users"\).*$/gm) ?? [];
    expect(loads).toHaveLength(2);
    for (const load of loads) expect(load).toMatch(/= asStoredIdentity\(await db\.from\("users"\)/);
  });

  it("src/exulu/recall/service.ts: post-processing prompts run as the job's creator", () => {
    expect(read("src/exulu/recall/service.ts")).toMatch(
      /const user = asStoredIdentity\(await db\("users"\)\.where\(\{ id: job\.created_by \}\)\.first\(\)\)/,
    );
  });

  it("src/exulu/channels/access.ts: the channel access check", () => {
    expect(read("src/exulu/channels/access.ts")).toMatch(
      /const user = asStoredIdentity\(await p\.db\("users"\)\.where\(\{ id: p\.userId \}\)\.first\(\)\)/,
    );
  });

  it("src/auth/auth.ts: the session-token branch", () => {
    const src = read("src/auth/auth.ts");
    const tokenBranch = src.slice(src.indexOf("if (authtoken)"), src.indexOf("if (apikey)"));
    expect(tokenBranch).toMatch(/user:\s*asStoredIdentity\(user\)/);
  });
});
