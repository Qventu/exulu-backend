import { hashSharePassword } from "./shared-artifacts";
import { evaluateGuestChatAccess, publicAgentView } from "./public-agents";

describe("publicAgentView", () => {
  test("projects ONLY the whitelisted fields", () => {
    const row = {
      id: "a1",
      name: "Support Bot",
      description: "Helps",
      image: "s3/avatar.png",
      welcomemessage: "Hi!",
      instructions: "SECRET SYSTEM PROMPT",
      model: "gpt-x",
      guest_access: true,
      guest_auth_mode: "password",
      guest_password_hash: "$2a$10$secret",
      guest_cover_image: "s3/cover.jpg",
      animation_idle: "s3/idle.json",
      animation_responding: "s3/responding.json",
    } as any;
    const view = publicAgentView(row, "/agents/litellm/run");
    expect(view).toEqual({
      id: "a1",
      name: "Support Bot",
      description: "Helps",
      image: "s3/avatar.png",
      welcomemessage: "Hi!",
      welcomemessage_translations: {},
      slug: "/agents/litellm/run",
      guest_auth_mode: "password",
      guest_has_cover: true,
      guest_has_idle_animation: true,
      guest_has_responding_animation: true,
      guest_files_enabled: false,
    });
    expect(JSON.stringify(view)).not.toContain("SECRET");
    expect(JSON.stringify(view)).not.toContain("$2a$");
  });

  test("passes the welcome message's language versions through", () => {
    const view = publicAgentView(
      { id: "a4", welcomemessage: "Hello", welcomemessage_translations: { de: "Hallo" } },
      "/s",
    );
    expect(view.welcomemessage).toBe("Hello");
    expect(view.welcomemessage_translations).toEqual({ de: "Hallo" });
  });

  test("reads language versions stored as a JSON string", () => {
    // json columns come back as strings on some driver paths.
    const view = publicAgentView(
      { id: "a5", welcomemessage_translations: '{"de":"Hallo"}' },
      "/s",
    );
    expect(view.welcomemessage_translations).toEqual({ de: "Hallo" });
  });

  test("keeps only well-formed language versions", () => {
    // The column is free-form JSON an admin API call can write anything into,
    // and this projection is served to anonymous visitors.
    const view = publicAgentView(
      {
        id: "a6",
        welcomemessage_translations: {
          de: "  Hallo  ",
          "pt-BR": "Olá",
          fr: "",
          es: "   ",
          en: 42,
          "not a locale!": "x",
          __proto__: "y",
          nested: { de: "z" },
        },
      } as any,
      "/s",
    );
    expect(view.welcomemessage_translations).toEqual({ de: "Hallo", "pt-BR": "Olá" });
  });

  test.each([null, undefined, "", "not json", "[1,2]", 7, ["de"]])(
    "treats %p as no language versions",
    (raw) => {
      const view = publicAgentView({ id: "a7", welcomemessage_translations: raw } as any, "/s");
      expect(view.welcomemessage_translations).toEqual({});
    },
  );

  test("exposes animation PRESENCE but never the storage keys", () => {
    // The guest chat needs to know an animation exists so it can request it
    // from /public-agents/:id/animation/:kind. It must never learn where the
    // object actually lives — same contract as guest_cover_image.
    const view = publicAgentView(
      {
        id: "a3",
        animation_idle: "s3/internal/path/idle.json",
        animation_responding: "s3/internal/path/responding.json",
        guest_cover_image: "s3/internal/path/cover.jpg",
      } as any,
      "",
    );
    expect(view.guest_has_idle_animation).toBe(true);
    expect(view.guest_has_responding_animation).toBe(true);
    expect(JSON.stringify(view)).not.toContain("s3/internal/path");
  });

  test("animation flags are false when the agent has none", () => {
    const view = publicAgentView({ id: "a4" } as any, "");
    expect(view.guest_has_idle_animation).toBe(false);
    expect(view.guest_has_responding_animation).toBe(false);
  });

  test("null-safe defaults", () => {
    const view = publicAgentView({ id: "a2" } as any, "");
    expect(view).toEqual({
      id: "a2",
      name: "",
      description: "",
      image: null,
      welcomemessage: "",
      welcomemessage_translations: {},
      slug: "",
      guest_auth_mode: "regular",
      guest_has_cover: false,
      guest_has_idle_animation: false,
      guest_has_responding_animation: false,
      guest_files_enabled: false,
    });
  });

  it("reports files for signed-in guests of an agent with a file sandbox, without exposing the column", () => {
    const view = (row: object) => publicAgentView({ id: "a3", ...row } as any, "");
    expect(view({ sandbox_enabled: true, guest_auth_mode: "regular" }).guest_files_enabled).toBe(true);
    expect(view({ sandbox_enabled: true, guest_auth_mode: "password" }).guest_files_enabled).toBe(false);
    expect(view({ sandbox_enabled: true, guest_auth_mode: "public" }).guest_files_enabled).toBe(false);
    expect(view({ sandbox_enabled: false, guest_auth_mode: "regular" }).guest_files_enabled).toBe(false);
    expect(view({ sandbox_enabled: true })).not.toHaveProperty("sandbox_enabled");
  });
});

describe("evaluateGuestChatAccess — anonymous (no userId)", () => {
  test("rights_mode=public stays allowed (legacy behavior)", async () => {
    const gate = await evaluateGuestChatAccess(
      { rights_mode: "public" } as any,
      undefined,
      undefined,
    );
    expect(gate).toEqual({ allowed: true, via: "rbac-public" });
  });

  test("guest_access off → 401", async () => {
    const gate = await evaluateGuestChatAccess(
      { rights_mode: "private", guest_access: false } as any,
      undefined,
      undefined,
    );
    expect(gate.allowed).toBe(false);
    if (!gate.allowed) expect(gate.status).toBe(401);
  });

  test("guest public mode → allowed", async () => {
    const gate = await evaluateGuestChatAccess(
      { rights_mode: "private", guest_access: true, guest_auth_mode: "public" } as any,
      undefined,
      undefined,
    );
    expect(gate).toEqual({ allowed: true, via: "guest" });
  });

  test("guest password mode: correct password allowed, wrong/missing rejected", async () => {
    const hash = await hashSharePassword("hunter2");
    const agent = {
      rights_mode: "private",
      guest_access: true,
      guest_auth_mode: "password",
      guest_password_hash: hash,
    } as any;
    expect(await evaluateGuestChatAccess(agent, undefined, "hunter2")).toEqual({
      allowed: true,
      via: "guest",
    });
    const wrong = await evaluateGuestChatAccess(agent, undefined, "nope");
    expect(wrong.allowed).toBe(false);
    const missing = await evaluateGuestChatAccess(agent, undefined, undefined);
    expect(missing.allowed).toBe(false);
  });

  test("guest regular (login) mode rejects anonymous", async () => {
    const gate = await evaluateGuestChatAccess(
      { rights_mode: "private", guest_access: true, guest_auth_mode: "regular" } as any,
      undefined,
      undefined,
    );
    expect(gate.allowed).toBe(false);
  });
});

describe("evaluateGuestChatAccess — authenticated (userId present)", () => {
  test("any authenticated user allowed when guest_access on (any mode)", async () => {
    for (const mode of ["public", "password", "regular"]) {
      const gate = await evaluateGuestChatAccess(
        { rights_mode: "private", guest_access: true, guest_auth_mode: mode } as any,
        "user-1",
        undefined,
      );
      expect(gate).toEqual({ allowed: true, via: "guest" });
    }
  });

  test("authenticated + guest_access off → not allowed via guest (falls back to RBAC)", async () => {
    const gate = await evaluateGuestChatAccess(
      { rights_mode: "private", guest_access: false } as any,
      "user-1",
      undefined,
    );
    expect(gate.allowed).toBe(false);
  });

  test("authenticated + rights_mode=public + guest_access off → falls back to RBAC (not allowed here)", async () => {
    const gate = await evaluateGuestChatAccess(
      { rights_mode: "public", guest_access: false } as any,
      "user-1",
      undefined,
    );
    expect(gate).toEqual({ allowed: false, status: 401, message: "Authentication required." });
  });
});

describe("evaluateGuestChatAccess — anonymous password-mode edge case", () => {
  test("password mode with no stored hash rejects even when a password is sent", async () => {
    const gate = await evaluateGuestChatAccess(
      {
        rights_mode: "private",
        guest_access: true,
        guest_auth_mode: "password",
        guest_password_hash: null,
      } as any,
      undefined,
      "hunter2",
    );
    expect(gate).toEqual({ allowed: false, status: 401, message: "Password required." });
  });
});

describe("evaluateGuestChatAccess — guest config governs anonymous access (footgun fix)", () => {
  test("guest password mode overrides legacy rights_mode=public: wrong/missing password rejected", async () => {
    const hash = await hashSharePassword("hunter2");
    const agent = {
      rights_mode: "public",
      guest_access: true,
      guest_auth_mode: "password",
      guest_password_hash: hash,
    } as any;
    const missing = await evaluateGuestChatAccess(agent, undefined, undefined);
    expect(missing.allowed).toBe(false);
    const wrong = await evaluateGuestChatAccess(agent, undefined, "nope");
    expect(wrong.allowed).toBe(false);
    expect(await evaluateGuestChatAccess(agent, undefined, "hunter2")).toEqual({
      allowed: true,
      via: "guest",
    });
  });

  test("guest regular (login) mode overrides legacy rights_mode=public for anonymous", async () => {
    const gate = await evaluateGuestChatAccess(
      { rights_mode: "public", guest_access: true, guest_auth_mode: "regular" } as any,
      undefined,
      undefined,
    );
    expect(gate.allowed).toBe(false);
  });
});
