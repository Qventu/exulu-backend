import bcrypt from "bcryptjs";
import { apiKeySlug, assertSuperAdminKeyGrants, newApiKeyCredentials } from "./create-api-key";

describe("newApiKeyCredentials", () => {
  it("returns a key in the shape auth.ts parses, and stores only its hash", async () => {
    const result = await newApiKeyCredentials("  Mein Dienst ", 4);
    expect(result.name).toBe("Mein Dienst");
    expect(result.key).toMatch(/^sk_[a-z0-9]{13}_[a-z0-9]{13}\/mein_dienst$/);

    const plain = result.key.slice(0, result.key.lastIndexOf("/"));
    const hash = result.stored.slice(0, result.stored.lastIndexOf("/"));
    expect(result.stored.endsWith("/mein_dienst")).toBe(true);
    expect(result.stored).not.toContain(plain);
    expect(await bcrypt.compare(plain, hash)).toBe(true);
    expect(result.email).toBe(`${hash}@exulu-api-user.com`);
  });

  it("uses the salt rounds it is given", async () => {
    const result = await newApiKeyCredentials("x", 5);
    expect(bcrypt.getRounds(result.stored.slice(0, result.stored.lastIndexOf("/")))).toBe(5);
  });

  it("generates a different key every time", async () => {
    const a = await newApiKeyCredentials("x", 4);
    const b = await newApiKeyCredentials("x", 4);
    expect(a.key).not.toBe(b.key);
  });

  it.each([undefined, null, "", "   ", 5])("refuses the name %p", async (name) => {
    await expect(newApiKeyCredentials(name, 4)).rejects.toThrow("An API key needs a name.");
  });

  it("refuses an overlong name", async () => {
    await expect(newApiKeyCredentials("a".repeat(101), 4)).rejects.toThrow("at most 100 characters");
  });
});

describe("apiKeySlug", () => {
  it("keeps only [a-z0-9_-], so the slug can never contain a slash", () => {
    expect(apiKeySlug("Prod/EU Köln")).toBe("prodeu_kln");
  });

  it("falls back to 'key' when nothing is left", () => {
    expect(apiKeySlug("///")).toBe("key");
  });
});

describe("assertSuperAdminKeyGrants", () => {
  it("accepts a role-scoped key with a role, or as super admin", () => {
    expect(() => assertSuperAdminKeyGrants({ scope_mode: "admin", role: "r1" })).not.toThrow();
    expect(() => assertSuperAdminKeyGrants({ scope_mode: "admin", super_admin: true })).not.toThrow();
  });

  it("refuses a role-scoped key that has neither", () => {
    expect(() => assertSuperAdminKeyGrants({ scope_mode: "admin" })).toThrow(
      "An API key with role scope needs a role.",
    );
  });

  it("refuses a missing or unknown scope", () => {
    expect(() => assertSuperAdminKeyGrants({})).toThrow("scope_mode is required");
    expect(() => assertSuperAdminKeyGrants({ scope_mode: "everything" })).toThrow("scope_mode is required");
  });

  it("needs agents for an agents-scoped key, and never makes it super admin", () => {
    expect(() => assertSuperAdminKeyGrants({ scope_mode: "agents", agent_ids: ["a1"] })).not.toThrow();
    expect(() => assertSuperAdminKeyGrants({ scope_mode: "agents", agent_ids: [] })).toThrow(
      "needs at least one agent",
    );
    expect(() =>
      assertSuperAdminKeyGrants({ scope_mode: "agents", agent_ids: ["a1"], super_admin: true }),
    ).toThrow("cannot be a super admin");
  });
});
