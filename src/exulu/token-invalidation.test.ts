import { readFileSync } from "node:fs";
import { join } from "node:path";
import { invalidateOwnTokens, invalidateUserTokens } from "./token-invalidation";

const NOW = new Date("2026-12-18T12:00:00.123Z");
const SECONDS = Math.floor(NOW.getTime() / 1000);

type Row = { id: number; type?: string };

/** Records every call; `rows` are the users table. */
function makeDb(rows: Row[] = []) {
  const updates: Array<{ where: any; data: any }> = [];
  const selects: any[] = [];
  const db: any = (table: string) => {
    expect(table).toBe("users");
    let where: any = {};
    const q: any = {
      where(w: any) {
        where = w;
        return q;
      },
      select() {
        return q;
      },
      async first() {
        selects.push(where);
        return rows.find((r) => String(r.id) === String(where.id));
      },
      async update(data: any) {
        updates.push({ where, data });
        return 1;
      },
    };
    return q;
  };
  return { db, updates, selects };
}

const person = (extra: any = {}) => ({ id: 7, type: "user", ...extra }) as any;
const bodyOf = (r: any) => r.body;

describe("invalidateOwnTokens", () => {
  it("sets the caller's cutoff and returns it in seconds", async () => {
    const { db, updates } = makeDb();
    const res = await invalidateOwnTokens(db, person(), NOW);
    expect(res).toEqual({ status: 200, body: { valid_after: SECONDS } });
    expect(updates).toEqual([{ where: { id: 7 }, data: { tokens_valid_after: NOW } }]);
  });

  it("refuses an API key and a companion-forwarded request, and writes nothing", async () => {
    const { db, updates } = makeDb();
    for (const caller of [person({ type: "api" }), person({ via_companion: true })]) {
      const res = await invalidateOwnTokens(db, caller, NOW);
      expect(res.status).toBe(403);
      expect(bodyOf(res)).toEqual({ detail: "Personal tokens can only be renewed by the signed-in person." });
    }
    expect(updates).toHaveLength(0);
  });
});

describe("invalidateUserTokens", () => {
  const target = { id: 12, type: "user" };

  it("is allowed for a super-admin person and for users:write", async () => {
    for (const caller of [person({ super_admin: true }), person({ role: { users: "write" } })]) {
      const { db, updates } = makeDb([target]);
      const res = await invalidateUserTokens(db, caller, "12", NOW);
      expect(res).toEqual({ status: 200, body: { valid_after: SECONDS } });
      expect(updates).toEqual([{ where: { id: 12 }, data: { tokens_valid_after: NOW } }]);
    }
  });

  it("is refused for users:read, no role, and any API key, with no lookup and no write", async () => {
    const callers = [
      person({ role: { users: "read" } }),
      person({ role: { users: null } }),
      person(),
      person({ type: "api", super_admin: true }),
      person({ type: "api", role: { users: "write" } }),
      person({ via_companion: true, super_admin: true }),
    ];
    for (const caller of callers) {
      const { db, updates, selects } = makeDb([target]);
      const res = await invalidateUserTokens(db, caller, "12", NOW);
      expect(res.status).toBe(403);
      expect(bodyOf(res)).toEqual({ detail: "You are not authorized to invalidate this user's tokens." });
      expect(updates).toHaveLength(0);
      expect(selects).toHaveLength(0);
    }
  });

  it("gives 404 for a missing id, a non-numeric id and an api-type row, and writes nothing", async () => {
    const admin = person({ super_admin: true });
    const { db, updates, selects } = makeDb([target, { id: 13, type: "api" }]);
    for (const id of ["99", "13"]) {
      const res = await invalidateUserTokens(db, admin, id, NOW);
      expect(res).toEqual({ status: 404, body: { detail: "User not found." } });
    }
    expect(selects).toHaveLength(2);
    // Ids that cannot be a users.id never reach the database.
    for (const id of ["abc", "12abc", "", "0", "99999999999", "9007199254740991"]) {
      const res = await invalidateUserTokens(db, admin, id, NOW);
      expect(res).toEqual({ status: 404, body: { detail: "User not found." } });
    }
    expect(selects).toHaveLength(2);
    expect(updates).toHaveLength(0);
  });
});

describe("routes.ts wiring", () => {
  const src = readFileSync(join(__dirname, "routes.ts"), "utf8");

  const handlerText = (route: string) => {
    const start = src.indexOf(`app.post("${route}"`);
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf("\n  app.", start + 10);
    return src.slice(start, next === -1 ? undefined : next);
  };

  it("registers both routes", () => {
    expect(src).toMatch(/app\.post\("\/me\/tokens\/invalidate"/);
    expect(src).toMatch(/app\.post\("\/users\/:id\/tokens\/invalidate"/);
  });

  it.each([
    ["/me/tokens/invalidate", "invalidateOwnTokens"],
    ["/users/:id/tokens/invalidate", "invalidateUserTokens"],
  ])("%s authenticates before calling %s", (route, fn) => {
    const text = handlerText(route);
    const auth = text.indexOf("requestValidators.authenticate");
    const call = text.indexOf(`${fn}(`);
    expect(auth).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(-1);
    expect(auth).toBeLessThan(call);
  });
});
