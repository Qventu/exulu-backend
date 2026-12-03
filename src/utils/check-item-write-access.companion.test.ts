import { checkItemWriteAccess } from "./check-item-write-access";
import { postgresClient } from "@SRC/postgres/client";

jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn() }));

type Grant = { access_type: "User" | "Role" | "Team"; user_id?: number; role_id?: string; team_id?: string; rights: string };

/**
 * A fake rbac table that evaluates the where-clauses the function builds, so
 * the test sees what a real database would answer instead of a canned row.
 */
function fakeDb(grants: Grant[]) {
  const matches = (row: any, cond: any) => Object.entries(cond).every(([k, v]) => row[k] === v);
  const build = (rows: any[]) => {
    const q: any = {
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
      andWhere: (arg: any) => q.where(arg),
      first: async () => rows[0],
    };
    return q;
  };
  const rows = grants.map((g) => ({ entity: "products_items", target_resource_id: "i1", ...g }));
  (postgresClient as jest.Mock).mockResolvedValue({ db: { from: () => build(rows) } });
}

const context = { id: "products" };
const base = { id: 5, type: "user", super_admin: false, team: "t1", role: "r1" } as any;
const companion = { ...base, via_companion: true } as any;
const teamWrite: Grant = { access_type: "Team", team_id: "t1", rights: "write" };

const records = {
  public: { id: "i1", rights_mode: "public" },
  privateOther: { id: "i1", rights_mode: "private", created_by: "7" },
  teamsNoGrant: { id: "i1", rights_mode: "teams", created_by: "7" },
  teams: { id: "i1", rights_mode: "teams" },
};

describe("checkItemWriteAccess via companion", () => {
  beforeEach(() => (postgresClient as jest.Mock).mockReset());

  it("refuses a public row", async () => {
    fakeDb([]);
    expect(await checkItemWriteAccess(context, records.public, companion)).toBe(false);
  });
  it("refuses a private row of another creator", async () => {
    fakeDb([]);
    expect(await checkItemWriteAccess(context, records.privateOther, companion)).toBe(false);
  });
  it("refuses the creator's own row without a grant", async () => {
    fakeDb([]);
    expect(
      await checkItemWriteAccess(context, { id: "i1", rights_mode: "private", created_by: "5" }, companion),
    ).toBe(false);
  });
  it("refuses a teams row without an rbac row", async () => {
    fakeDb([]);
    expect(await checkItemWriteAccess(context, records.teamsNoGrant, companion)).toBe(false);
  });
  it("allows a write grant for the user's team", async () => {
    fakeDb([teamWrite]);
    expect(await checkItemWriteAccess(context, records.teams, companion)).toBe(true);
  });
  it("refuses a read-only grant", async () => {
    fakeDb([{ ...teamWrite, rights: "read" }]);
    expect(await checkItemWriteAccess(context, records.teams, companion)).toBe(false);
  });
  it("refuses a grant for another team", async () => {
    fakeDb([{ ...teamWrite, team_id: "t2" }]);
    expect(await checkItemWriteAccess(context, records.teams, companion)).toBe(false);
  });
  it("allows a user grant on a users row and a role grant on a roles row", async () => {
    fakeDb([{ access_type: "User", user_id: 5, rights: "write" }]);
    expect(await checkItemWriteAccess(context, { id: "i1", rights_mode: "users" }, companion)).toBe(true);
    fakeDb([{ access_type: "Role", role_id: "r1", rights: "write" }]);
    expect(await checkItemWriteAccess(context, { id: "i1", rights_mode: "roles" }, companion)).toBe(true);
  });
  // rbac rows survive a change of rights_mode: a grant whose kind the row's
  // rights_mode does not name is stale and gives nothing (as for reads).
  it("refuses a stale team write grant on a private or public row", async () => {
    fakeDb([teamWrite]);
    expect(await checkItemWriteAccess(context, records.public, companion)).toBe(false);
    expect(await checkItemWriteAccess(context, records.privateOther, companion)).toBe(false);
  });
  it("refuses a user or role write grant on a teams row", async () => {
    fakeDb([{ access_type: "User", user_id: 5, rights: "write" }]);
    expect(await checkItemWriteAccess(context, records.teams, companion)).toBe(false);
    fakeDb([{ access_type: "Role", role_id: "r1", rights: "write" }]);
    expect(await checkItemWriteAccess(context, records.teams, companion)).toBe(false);
  });
  it("does not let super_admin or an admin api key bypass", async () => {
    fakeDb([]);
    expect(await checkItemWriteAccess(context, records.public, { ...companion, super_admin: true })).toBe(false);
    expect(await checkItemWriteAccess(context, records.public, { ...companion, type: "api" })).toBe(false);
  });
  it("a user without team or role gets nothing from team or role grants", async () => {
    fakeDb([teamWrite, { access_type: "Role", role_id: "r1", rights: "write" }]);
    expect(await checkItemWriteAccess(context, records.teams, { id: 5, via_companion: true } as any)).toBe(false);
  });
});

describe("checkItemWriteAccess without via_companion (unchanged)", () => {
  beforeEach(() => (postgresClient as jest.Mock).mockReset());

  it("public row -> true", async () => {
    fakeDb([]);
    expect(await checkItemWriteAccess(context, records.public, base)).toBe(true);
  });
  it("private row of another creator -> false", async () => {
    fakeDb([]);
    expect(await checkItemWriteAccess(context, records.privateOther, base)).toBe(false);
  });
  it("private row of the creator -> true", async () => {
    fakeDb([]);
    expect(await checkItemWriteAccess(context, { id: "i1", rights_mode: "private", created_by: "5" }, base)).toBe(true);
  });
  it("teams row without an rbac row -> false", async () => {
    fakeDb([]);
    expect(await checkItemWriteAccess(context, records.teamsNoGrant, base)).toBe(false);
  });
  it("teams row with a team write grant -> true", async () => {
    fakeDb([teamWrite]);
    expect(await checkItemWriteAccess(context, records.teams, base)).toBe(true);
  });
  it("teams row with a team read grant -> false", async () => {
    fakeDb([{ ...teamWrite, rights: "read" }]);
    expect(await checkItemWriteAccess(context, records.teams, base)).toBe(false);
  });
});
