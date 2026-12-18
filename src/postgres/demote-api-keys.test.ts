import { demoteApiKeys } from "./init-exulu-db";

jest.mock("./client", () => ({ postgresClient: jest.fn() }));

function makeDb(hasUsers: boolean, changed = 2) {
  const calls: { where?: any; update?: any } = {};
  const db: any = (table: string) => {
    expect(table).toBe("users");
    const chain: any = {
      where: (w: any) => {
        calls.where = w;
        return chain;
      },
      update: async (u: any) => {
        calls.update = u;
        return changed;
      },
    };
    return chain;
  };
  db.schema = { hasTable: jest.fn(async () => hasUsers) };
  return { db, calls };
}

it("sets super_admin false on api rows that have it, and nothing else", async () => {
  const { db, calls } = makeDb(true, 3);
  await expect(demoteApiKeys(db)).resolves.toBe(3);
  expect(calls.where).toEqual({ type: "api", super_admin: true });
  expect(calls.update).toEqual({ super_admin: false });
});

it("is a no-op when the users table does not exist", async () => {
  const { db, calls } = makeDb(false);
  await expect(demoteApiKeys(db)).resolves.toBe(0);
  expect(calls.update).toBeUndefined();
});
