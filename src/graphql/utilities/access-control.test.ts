import knex from "knex";
import { applyAccessControl, hasAgentsReadAccess, hasAgentsWriteAccess } from "./access-control";

describe("hasAgentsReadAccess", () => {
  it("allows super admins regardless of role", () => {
    expect(hasAgentsReadAccess({ super_admin: true } as any)).toBe(true);
  });

  it("allows a role with read or write rights on agents", () => {
    expect(hasAgentsReadAccess({ role: { agents: "read" } } as any)).toBe(true);
    expect(hasAgentsReadAccess({ role: { agents: "write" } } as any)).toBe(true);
  });

  it("refuses a signed-in user without agents rights, guests, and no user at all", () => {
    expect(hasAgentsReadAccess({ role: { agents: "none" } } as any)).toBe(false);
    expect(hasAgentsReadAccess({ role: {} } as any)).toBe(false);
    expect(hasAgentsReadAccess({} as any)).toBe(false);
    expect(hasAgentsReadAccess(undefined)).toBe(false);
  });
});

describe("hasAgentsWriteAccess", () => {
  it("is true for super admins and agents:write only", () => {
    expect(hasAgentsWriteAccess({ super_admin: true } as any)).toBe(true);
    expect(hasAgentsWriteAccess({ role: { agents: "write" } } as any)).toBe(true);
    expect(hasAgentsWriteAccess({ role: { agents: "read" } } as any)).toBe(false);
    expect(hasAgentsWriteAccess(undefined)).toBe(false);
  });
});

describe("applyAccessControl via companion", () => {
  const db = knex({ client: "pg" });
  const rbacTable: any = {
    name: { singular: "sea_variations_items", plural: "sea_variations_items" },
    RBAC: true,
  };
  const ext = {
    id: 7,
    role: { id: "r1", name: "external" },
    team: { id: "t1" },
    via_companion: true,
  } as any;
  const sqlFor = (table: any, user: any) =>
    applyAccessControl(table, db(table.name.plural), user).toString();

  const rbacExists = (accessType: string, col: string, val: string | number) =>
    `exists (select * from "rbac" where rbac.target_resource_id = sea_variations_items.id and "rbac"."entity" = 'sea_variations_items' and "rbac"."access_type" = '${accessType}' and "rbac"."${col}" = ${val})`;

  // Captured from the unmodified function for the same fixture.
  const BEFORE_FULL =
    `select * from "sea_variations_items" where ("rights_mode" = 'public' or "created_by" = 7 or ("rights_mode" = 'users' and ${rbacExists("User", "user_id", 7)}) or ("rights_mode" = 'roles' and ${rbacExists("Role", "role_id", "'r1'")}) or ("rights_mode" = 'teams' and ${rbacExists("Team", "team_id", "'t1'")}))`;
  const BEFORE_USER_ONLY =
    `select * from "sea_variations_items" where ("rights_mode" = 'public' or "created_by" = 7 or ("rights_mode" = 'users' and ${rbacExists("User", "user_id", 7)}))`;

  const COMPANION_FULL = `select * from "sea_variations_items" where (("rights_mode" = 'users' and ${rbacExists("User", "user_id", 7)}) or ("rights_mode" = 'roles' and ${rbacExists("Role", "role_id", "'r1'")}) or ("rights_mode" = 'teams' and ${rbacExists("Team", "team_id", "'t1'")}))`;

  it("has no public and no created_by branch, keeps user, role and team grants", () => {
    const sql = sqlFor(rbacTable, ext);
    expect(sql).not.toContain(`'public'`);
    expect(sql).not.toContain("created_by");
    expect(sql).toBe(COMPANION_FULL);
  });

  it("prefixes every column for a companion user when field_prefix is set", () => {
    const sql = applyAccessControl(
      rbacTable,
      db("sea_variations_items as items"),
      ext,
      "items",
    ).toString();
    const exists = (accessType: string, col: string, val: string | number) =>
      `exists (select * from "rbac" where rbac.target_resource_id = items.id and "rbac"."entity" = 'sea_variations_items' and "rbac"."access_type" = '${accessType}' and "rbac"."${col}" = ${val})`;
    expect(sql).toBe(
      `select * from "sea_variations_items" as "items" where (("items"."rights_mode" = 'users' and ${exists("User", "user_id", 7)}) or ("items"."rights_mode" = 'roles' and ${exists("Role", "role_id", "'r1'")}) or ("items"."rights_mode" = 'teams' and ${exists("Team", "team_id", "'t1'")}))`,
    );
  });

  it("returns nothing for a table without RBAC", () => {
    expect(sqlFor({ ...rbacTable, RBAC: false }, ext)).toBe(
      `select * from "sea_variations_items" where 1 = 0`,
    );
  });

  it("gives a user without team or role only the user branch, without error", () => {
    const sql = sqlFor(rbacTable, { ...ext, team: undefined, role: undefined });
    expect(sql).not.toContain("team_id");
    expect(sql).not.toContain("role_id");
    expect(sql).not.toContain("undefined");
    expect(sql).not.toContain(`'public'`);
    expect(sql).not.toContain("created_by");
    expect(sql).toContain(`"rbac"."user_id" = 7`);
  });

  it("does not let a super admin marker bypass the filter", () => {
    expect(sqlFor(rbacTable, { ...ext, super_admin: true })).toBe(COMPANION_FULL);
    expect(sqlFor({ ...rbacTable, RBAC: false }, { ...ext, super_admin: true })).toBe(
      `select * from "sea_variations_items" where 1 = 0`,
    );
  });

  it("is byte-identical to the unmodified filter without the marker", () => {
    expect(sqlFor(rbacTable, { ...ext, via_companion: undefined })).toBe(BEFORE_FULL);
    expect(sqlFor(rbacTable, { ...ext, via_companion: false })).toBe(BEFORE_FULL);
    expect(sqlFor(rbacTable, { id: 7 })).toBe(BEFORE_USER_ONLY);
    expect(sqlFor({ ...rbacTable, RBAC: false }, { id: 7 })).toBe(
      `select * from "sea_variations_items"`,
    );
  });
});
