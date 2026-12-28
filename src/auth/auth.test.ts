import bcrypt from "bcryptjs";
import { authentication } from "./auth";

/**
 * A knex stub: `users` resolves to the given rows (awaited directly for the
 * api-key list, `.first()` for the session lookup); roles, teams and projects
 * find nothing; the last_used update is accepted.
 */
function stubDb(users: Record<string, unknown>[]) {
  const query = (table: string) => {
    const rows = table === "users" ? users : [];
    const q: any = {
      select: () => q,
      where: () => q,
      whereRaw: () => q,
      update: () => q,
      returning: async () => [],
      first: async () => rows[0],
      then: (resolve: (value: unknown) => void, reject: (error: unknown) => void) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    return q;
  };
  return Object.assign((table: string) => query(table), { from: query }) as any;
}

describe("authentication with an API key", () => {
  it("never returns a super admin, even when the stored key row says so", async () => {
    const secret = "sk_abc_def";
    const hash = await bcrypt.hash(secret, 4);
    const db = stubDb([{ id: 9, type: "api", super_admin: true, apikey: `${hash}/ops_key` }]);

    const result = await authentication({ apikey: `${secret}/ops_key`, db });

    expect(result.error).toBe(false);
    expect(result.user).toMatchObject({ id: 9, type: "api", super_admin: false });
  });
});

describe("authentication with a session token", () => {
  it("demotes a key row found by email", async () => {
    const db = stubDb([{ id: 9, type: "api", super_admin: true, email: "x@exulu-api-user.com" }]);
    const result = await authentication({ authtoken: { email: "x@exulu-api-user.com", iat: Math.floor(Date.now() / 1000) }, db });
    expect(result.user).toMatchObject({ id: 9, super_admin: false });
  });

  it("keeps a super-admin person a super admin", async () => {
    const db = stubDb([{ id: 1, type: "user", super_admin: true, email: "admin@example.com" }]);
    const result = await authentication({ authtoken: { email: "admin@example.com", iat: Math.floor(Date.now() / 1000) }, db });
    expect(result.user).toMatchObject({ id: 1, super_admin: true });
  });
});
