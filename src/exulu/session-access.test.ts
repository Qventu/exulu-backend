import { hasSessionAccess } from "./session-access";

jest.mock("@EE/entitlements", () => ({ checkLicense: () => ({ rbac: true }) }));

/**
 * A db that answers the rbac lookup the way Postgres does: only rows whose
 * `entity` and `target_resource_id` match the where clause come back. Grants
 * are stored the way the GraphQL mutations write them, under the SINGULAR
 * entity name.
 */
const fakeDb = (rbacRows: any[]) => ({
  from: (table: string) => ({
    where: (clause: Record<string, unknown>) => ({
      select: async () =>
        table === "rbac"
          ? rbacRows.filter((r) =>
              Object.entries(clause).every(([k, v]) => r[k] === v),
            )
          : [],
    }),
  }),
});

let n = 0;
const sessionSharedWith = (userId: number, rights: "read" | "write") => {
  const id = `session-${n++}`;
  const session = { id, rights_mode: "users", created_by: 1, user: 1 };
  const db = fakeDb([
    {
      entity: "agent_session",
      target_resource_id: id,
      access_type: "User",
      user_id: userId,
      rights,
    },
  ]);
  return { session, db };
};

const user = (id: number) => ({ id, email: `u${id}@x`, type: "user", super_admin: false }) as any;

describe("hasSessionAccess", () => {
  it("lets a user the session is shared with (read) read it", async () => {
    const { session, db } = sessionSharedWith(2, "read");
    await expect(hasSessionAccess(db, session, "read", user(2))).resolves.toBe(true);
  });

  it("does not let a read-only grantee write", async () => {
    const { session, db } = sessionSharedWith(2, "read");
    await expect(hasSessionAccess(db, session, "write", user(2))).resolves.toBe(false);
  });

  it("lets a write grantee both write and read", async () => {
    const a = sessionSharedWith(2, "write");
    await expect(hasSessionAccess(a.db, a.session, "write", user(2))).resolves.toBe(true);
    const b = sessionSharedWith(2, "write");
    await expect(hasSessionAccess(b.db, b.session, "read", user(2))).resolves.toBe(true);
  });

  it("refuses a user the session is not shared with", async () => {
    const { session, db } = sessionSharedWith(2, "write");
    await expect(hasSessionAccess(db, session, "read", user(3))).resolves.toBe(false);
  });

  it("lets the owner through without any grant", async () => {
    const { session, db } = sessionSharedWith(2, "read");
    await expect(hasSessionAccess(db, session, "write", user(1))).resolves.toBe(true);
  });
});
