import { USER_SELF_SERVICE_FIELDS, isOwnUserSelfServiceWrite } from "./user-self-service";

const user = { id: 7, type: "user", super_admin: false, role: { id: "r", users: "read" } };

const check = (overrides: Partial<Parameters<typeof isOwnUserSelfServiceWrite>[0]> = {}) =>
  isOwnUserSelfServiceWrite({
    tableNamePlural: "users",
    user,
    rowId: 7,
    inputKeys: ["favourite_agents"],
    ...overrides,
  });

describe("USER_SELF_SERVICE_FIELDS", () => {
  it("holds only per-user preferences, nothing that grants access", () => {
    expect([...USER_SELF_SERVICE_FIELDS].sort()).toEqual(
      [
        "favourite_agents",
        "favourite_artifacts",
        "favourite_contexts",
        "favourite_items",
        "favourite_projects",
        "personal_system_prompt",
        "recently_viewed_items",
      ].sort(),
    );
  });
});

describe("isOwnUserSelfServiceWrite", () => {
  it("allows the own row with allowlisted fields", () => {
    expect(check()).toBe(true);
    expect(check({ inputKeys: [...USER_SELF_SERVICE_FIELDS] })).toBe(true);
  });

  it("compares ids across number and string", () => {
    expect(check({ rowId: "7" })).toBe(true);
    expect(check({ user: { ...user, id: "7" }, rowId: 7 })).toBe(true);
    expect(check({ rowId: "70" })).toBe(false);
    expect(check({ rowId: "7 " })).toBe(false);
  });

  it.each([
    "role",
    "super_admin",
    "team",
    "email",
    "password",
    "type",
    "status",
    "apikey",
    "anthropic_token",
    "scope_mode",
    "agent_ids",
    "temporary_token",
    "RBAC",
    "created_by",
    "id",
    "firstname",
  ])("rejects an input that also carries %s", (forbidden) => {
    expect(check({ inputKeys: ["favourite_agents", forbidden] })).toBe(false);
    expect(check({ inputKeys: [forbidden] })).toBe(false);
  });

  it("rejects an empty input", () => {
    expect(check({ inputKeys: [] })).toBe(false);
  });

  it("rejects another user's row", () => {
    expect(check({ rowId: 8 })).toBe(false);
    expect(check({ rowId: undefined })).toBe(false);
    expect(check({ rowId: null })).toBe(false);
  });

  it("rejects a caller without an id", () => {
    expect(check({ user: { ...user, id: undefined }, rowId: undefined })).toBe(false);
    expect(check({ user: { ...user, id: null }, rowId: null })).toBe(false);
    expect(check({ user: undefined, rowId: 7 })).toBe(false);
  });

  it("applies to the users table only", () => {
    expect(check({ tableNamePlural: "agents" })).toBe(false);
    expect(check({ tableNamePlural: "variables" })).toBe(false);
  });

  it("does not apply to API keys or companion-forwarded requests", () => {
    expect(check({ user: { ...user, type: "api" } })).toBe(false);
    expect(check({ user: { ...user, via_companion: true } })).toBe(false);
  });

  describe("with a where filter (UpdateOne)", () => {
    it("allows a filter that pins exactly the caller's own id", () => {
      expect(check({ where: [{ id: { eq: 7 } }] })).toBe(true);
      expect(check({ where: [{ id: { eq: "7" } }] })).toBe(true);
      // a single object, should list coercion not have run
      expect(check({ where: { id: { eq: 7 } } })).toBe(true);
    });

    it.each([
      ["no filter", []],
      ["null", null],
      ["a different id", [{ id: { eq: 8 } }]],
      ["another column", [{ email: { eq: "a@example.com" } }]],
      ["id plus another column", [{ id: { eq: 7 }, email: { eq: "a@example.com" } }]],
      ["a second filter", [{ id: { eq: 7 } }, { email: { contains: "a" } }]],
      ["another operator", [{ id: { ne: 8 } }]],
      ["eq plus another operator", [{ id: { eq: 7, ne: 8 } }]],
      ["an or group", [{ id: { or: [{ eq: 7 }, { eq: 8 }] } }]],
      ["eq plus an or group", [{ id: { eq: 7, or: [{ eq: 8 }] } }]],
      ["an in list", [{ id: { in: [7] } }]],
    ])("rejects %s", (_name, where) => {
      expect(check({ where })).toBe(false);
    });

    it("still requires the resolved row to be the caller's", () => {
      expect(check({ where: [{ id: { eq: 7 } }], rowId: 8 })).toBe(false);
    });
  });
});
