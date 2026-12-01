import { hasCompanionWriteGrant } from "./write-grant";

type Grant = Record<string, any>;

/** Fake rbac table that evaluates the where-clauses the helper builds. */
function fakeDb(grants: Grant[]) {
  const matches = (row: any, cond: any) => Object.entries(cond).every(([k, v]) => row[k] === v);
  const build = (rows: any[]): any => ({
    where: (arg: any) => {
      if (typeof arg === "function") {
        const alts: any[] = [];
        const inner: any = {};
        inner.where = (c: any) => (alts.push(c), inner);
        inner.orWhere = (c: any) => (alts.push(c), inner);
        arg.call(inner);
        return build(rows.filter((r) => alts.some((a) => matches(r, a))));
      }
      return build(rows.filter((r) => matches(r, arg)));
    },
    andWhere(arg: any) {
      return this.where(arg);
    },
    first: async () => rows[0],
  });
  const tables: string[] = [];
  const rows = grants.map((g) => ({ entity: "e_items", target_resource_id: "row1", rights: "write", ...g }));
  const db: any = {
    from: (t: string) => (tables.push(t), build(rows)),
  };
  return { db, tables };
}

const user = { id: 5, team: { id: "t1" }, role: { id: "r1" } } as any;
const modeOf: Record<string, string> = { User: "users", Role: "roles", Team: "teams" };
// Default rights_mode: the one matching the (first) grant's kind.
const check = (
  grants: Grant[],
  u: any = user,
  entity = "e_items",
  id = "row1",
  mode: string = modeOf[grants[0]?.access_type] ?? "teams",
) => hasCompanionWriteGrant(fakeDb(grants).db, entity, id, u, mode);

describe("hasCompanionWriteGrant", () => {
  it("reads the rbac table", async () => {
    const { db, tables } = fakeDb([]);
    await hasCompanionWriteGrant(db, "e_items", "row1", user, "teams");
    expect(tables).toEqual(["rbac"]);
  });

  describe("the grant must match the row's rights_mode (as the read filter)", () => {
    const team = { access_type: "Team", team_id: "t1" };
    it("refuses a stale team write grant on a private row", async () => {
      expect(await check([team], user, "e_items", "row1", "private")).toBe(false);
    });
    it("refuses a stale team write grant on a public row", async () => {
      expect(await check([team], user, "e_items", "row1", "public")).toBe(false);
    });
    it("refuses a user write grant on a teams row", async () => {
      expect(await check([{ access_type: "User", user_id: 5 }], user, "e_items", "row1", "teams")).toBe(false);
    });
    it("refuses a role write grant on a users row", async () => {
      expect(await check([{ access_type: "Role", role_id: "r1" }], user, "e_items", "row1", "users")).toBe(false);
    });
    it("refuses a matching mode with a read grant", async () => {
      expect(await check([{ ...team, rights: "read" }], user, "e_items", "row1", "teams")).toBe(false);
    });
    it("refuses an unknown or missing rights_mode", async () => {
      expect(await check([team], user, "e_items", "row1", null as any)).toBe(false);
      expect(await check([team], user, "e_items", "row1", "something")).toBe(false);
    });
    it.each([
      ["users", { access_type: "User", user_id: 5 }],
      ["roles", { access_type: "Role", role_id: "r1" }],
      ["teams", { access_type: "Team", team_id: "t1" }],
    ])("accepts the matching mode %s with a write grant", async (mode, g) => {
      expect(await check([g], user, "e_items", "row1", mode)).toBe(true);
    });
  });

  it.each([
    ["user", { access_type: "User", user_id: 5 }],
    ["role", { access_type: "Role", role_id: "r1" }],
    ["team", { access_type: "Team", team_id: "t1" }],
  ])("accepts a %s write grant", async (_n, g) => {
    expect(await check([g])).toBe(true);
  });

  it("accepts a role or team given as a bare id", async () => {
    expect(await check([{ access_type: "Role", role_id: "r1" }], { id: 5, role: "r1" })).toBe(true);
    expect(await check([{ access_type: "Team", team_id: "t1" }], { id: 5, team: "t1" })).toBe(true);
    expect(await check([{ access_type: "Team", team_id: 3 }], { id: 5, team: { id: 3 } })).toBe(true);
  });

  it("refuses a read grant, another user, another row and another entity", async () => {
    expect(await check([{ access_type: "Team", team_id: "t1", rights: "read" }])).toBe(false);
    expect(await check([{ access_type: "User", user_id: 6 }])).toBe(false);
    expect(await check([{ access_type: "Team", team_id: "t1", target_resource_id: "other" }])).toBe(false);
    expect(await check([{ access_type: "Team", team_id: "t1", entity: "x" }])).toBe(false);
  });

  it("gives a user without team and role nothing from team/role grants", async () => {
    const grants = [
      { access_type: "Role", role_id: "r1" },
      { access_type: "Team", team_id: "t1" },
    ];
    expect(await check(grants, { id: 5 })).toBe(false);
    expect(await check(grants, { id: 5, role: { id: "" }, team: { id: undefined } })).toBe(false);
    expect(await check(grants, { id: 5, role: "", team: "" })).toBe(false);
  });

  it("does not match a Role grant with an undefined role id", async () => {
    expect(await check([{ access_type: "Role", role_id: undefined }], { id: 5 })).toBe(false);
  });
});
