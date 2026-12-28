import bcrypt from "bcryptjs";
import { authentication } from "./auth";

/**
 * The freshness gate as it runs inside authentication(): a stub db hands back the users
 * row, the real checkTokenFreshness decides. No database is involved.
 */

type Row = Record<string, any>;
const makeDb = (users: Row[]) => {
  const updates: any[] = [];
  const db: any = {
    from: (table: string) => {
      let criteria: Row | null = null;
      const rows = () => (table === "users" ? users.filter((u) => !criteria || Object.entries(criteria).every(([k, v]) => u[k] === v)) : []);
      const q: any = {
        select: () => q,
        whereRaw: () => q,
        where: (c: any, v?: any) => {
          criteria = typeof c === "string" ? { [c]: v } : c;
          return q;
        },
        first: async () => (table === "users" ? users[0] : undefined),
        update: (patch: any) => {
          updates.push({ table, patch });
          return { returning: async () => [{ id: 1 }] };
        },
        then: (res: any, rej: any) => Promise.resolve(rows()).then(res, rej),
      };
      return q;
    },
  };
  return { db, updates };
};

const nowSec = () => Math.floor(Date.now() / 1000);
const person = (extra: Row = {}) => ({ id: 7, type: "user", email: "a@b.c", tokens_valid_after: null, ...extra });
const token = (iat?: number) => ({ email: "A@b.c", ...(iat === undefined ? {} : { iat }) });

describe("authentication(): personal token freshness", () => {
  it("accepts a fresh token and returns the user", async () => {
    const { db } = makeDb([person()]);
    const result = await authentication({ authtoken: token(nowSec() - 60), db });
    expect(result.error).toBe(false);
    expect(result.code).toBe(200);
    expect(result.user?.id).toBe(7);
  });

  it("refuses a token issued before the row's tokens_valid_after", async () => {
    const cutoff = new Date((nowSec() - 30) * 1000);
    const { db } = makeDb([person({ tokens_valid_after: cutoff })]);
    const result = await authentication({ authtoken: token(nowSec() - 3600), db });
    expect(result).toEqual({ error: true, message: "This token was invalidated. Get a new one from the token page.", code: 401 });
  });

  it("accepts a token issued after the cutoff", async () => {
    const cutoff = new Date((nowSec() - 3600) * 1000);
    const { db } = makeDb([person({ tokens_valid_after: cutoff })]);
    const result = await authentication({ authtoken: token(nowSec() - 60), db });
    expect(result.error).toBe(false);
  });

  it("refuses a token older than 90 days", async () => {
    const { db } = makeDb([person()]);
    const result = await authentication({ authtoken: token(nowSec() - 91 * 86400), db });
    expect(result).toEqual({ error: true, message: "This token has expired. Get a new one from the token page.", code: 401 });
  });

  it("refuses a payload without iat", async () => {
    const { db } = makeDb([person()]);
    const result = await authentication({ authtoken: token(), db });
    expect(result).toEqual({ error: true, message: "Invalid token.", code: 401 });
  });
});

describe("authentication(): API keys are not subject to the freshness check", () => {
  it("accepts an API key whose user row has a tokens_valid_after in the future", async () => {
    const secret = "the-key-secret";
    const hash = await bcrypt.hash(secret, 4); // low cost: test speed only
    const future = new Date(Date.now() + 365 * 86400 * 1000);
    const { db, updates } = makeDb([{ id: 9, type: "api", apikey: `${hash}/mykey`, tokens_valid_after: future }]);
    const result = await authentication({ apikey: `${secret}/mykey`, db });
    expect(result.error).toBe(false);
    expect(result.code).toBe(200);
    expect(result.user?.id).toBe(9);
    expect(updates[0].patch.last_used).toBeInstanceOf(Date);
  });
});
