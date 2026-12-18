import { asKeyIdentity } from "./key-identity";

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
