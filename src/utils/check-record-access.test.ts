import { checkRecordAccess } from "./check-record-access";
import type { User } from "@EXULU_TYPES/models/user";
import { asKeyIdentity } from "@SRC/auth/key-identity";

const baseRole = {
  id: "r",
  name: "admin",
  agents: "read" as const,
  evals: "read" as const,
  workflows: "read" as const,
  variables: "read" as const,
  users: "read" as const,
};

let userIdCounter = 1000;
const adminApiUser = (overrides: Partial<User> = {}): User => ({
  id: userIdCounter++,
  email: "api@x",
  type: "api",
  super_admin: false,
  role: baseRole,
  ...overrides,
});

const agentsScopedApiUser = (agent_ids: string[]): User =>
  adminApiUser({ scope_mode: "agents", agent_ids });

let recordIdCounter = 0;
const newRecordId = () => `ag-test-${recordIdCounter++}`;

describe("checkRecordAccess (API key scoping changes)", () => {
  // A key is not more than its rights: no key bypasses record access. Keys
  // act with their role, like the person who issued them. Super-admin people
  // keep their bypass.
  test("a super-admin person bypasses", async () => {
    const user = adminApiUser({ type: "user", super_admin: true });
    const record = { id: newRecordId(), rights_mode: "private", created_by: "999" };
    await expect(checkRecordAccess(record as any, "read", user)).resolves.toBe(true);
    await expect(checkRecordAccess(record as any, "write", user)).resolves.toBe(true);
  });

  test("a key stored as super admin authenticates without the bypass, with scope_mode admin or none", async () => {
    for (const scope_mode of ["admin", undefined] as const) {
      // asKeyIdentity is what authentication applies to every key row.
      const user = asKeyIdentity(adminApiUser({ scope_mode, super_admin: true }));
      const record = { id: newRecordId(), rights_mode: "private", created_by: "999" };
      await expect(checkRecordAccess(record as any, "read", user)).resolves.toBe(false);
      await expect(checkRecordAccess(record as any, "write", user)).resolves.toBe(false);
    }
  });

  test("admin-scope API key that is not a super admin gets no bypass", async () => {
    for (const scope_mode of ["admin", undefined] as const) {
      const user = adminApiUser({ scope_mode });
      const record = { id: newRecordId(), rights_mode: "private", created_by: "999" };
      await expect(checkRecordAccess(record as any, "read", user)).resolves.toBe(false);
      await expect(checkRecordAccess(record as any, "write", user)).resolves.toBe(false);
    }
  });

  test("admin-scope API key still reads public records and its own", async () => {
    const user = adminApiUser({ scope_mode: "admin" });
    await expect(
      checkRecordAccess({ id: newRecordId(), rights_mode: "public", created_by: "999" } as any, "read", user),
    ).resolves.toBe(true);
    await expect(
      checkRecordAccess(
        { id: newRecordId(), rights_mode: "private", created_by: String(user.id) } as any,
        "write",
        user,
      ),
    ).resolves.toBe(true);
  });

  test("agents-scoped API user with id in agent_ids: read returns true", async () => {
    const id = newRecordId();
    const user = agentsScopedApiUser([id, "ag-other"]);
    const record = { id, rights_mode: "private", created_by: "999" };
    await expect(checkRecordAccess(record as any, "read", user)).resolves.toBe(true);
  });

  test("agents-scoped API user with id NOT in agent_ids returns false", async () => {
    const user = agentsScopedApiUser(["ag-other-only"]);
    const record = { id: newRecordId(), rights_mode: "private", created_by: "999" };
    await expect(checkRecordAccess(record as any, "read", user)).resolves.toBe(false);
  });

  test("agents-scoped API user is read-only even for whitelisted agent", async () => {
    const id = newRecordId();
    const user = agentsScopedApiUser([id]);
    const record = { id, rights_mode: "private", created_by: "999" };
    await expect(checkRecordAccess(record as any, "write", user)).resolves.toBe(false);
  });

  test("agents-scoped user with missing agent_ids returns false", async () => {
    for (const ids of [undefined, null as any, "x" as any]) {
      const user = adminApiUser({ scope_mode: "agents", agent_ids: ids });
      const record = { id: newRecordId(), rights_mode: "private", created_by: "999" };
      await expect(checkRecordAccess(record as any, "read", user)).resolves.toBe(false);
    }
  });
});

describe("checkRecordAccess (a write grant includes read)", () => {
  const person = (overrides: Partial<User> = {}): User =>
    ({ id: userIdCounter++, email: "p@x", type: "user", super_admin: false, role: baseRole, ...overrides }) as User;

  test("user grant: write reads and writes, read only reads, none does neither", async () => {
    for (const [rights, read, write] of [
      ["write", true, true],
      ["read", true, false],
      ["none", false, false],
    ] as const) {
      const user = person();
      const record = {
        id: newRecordId(),
        rights_mode: "users",
        created_by: "999",
        RBAC: { users: [{ id: user.id, rights }] },
      };
      await expect(checkRecordAccess(record as any, "read", user)).resolves.toBe(read);
      await expect(checkRecordAccess(record as any, "write", user)).resolves.toBe(write);
    }
  });

  test("role and team grants follow the same rule", async () => {
    const user = person({ team: { id: "t1", name: "T" } as any });
    const byRole = { id: newRecordId(), rights_mode: "roles", created_by: "999", RBAC: { roles: [{ id: "r", rights: "write" }] } };
    const byTeam = { id: newRecordId(), rights_mode: "teams", created_by: "999", RBAC: { teams: [{ id: "t1", rights: "write" }] } };
    for (const record of [byRole, byTeam]) {
      await expect(checkRecordAccess(record as any, "read", user)).resolves.toBe(true);
      await expect(checkRecordAccess(record as any, "write", user)).resolves.toBe(true);
    }
  });

  test("a user without a grant on a shared record is refused", async () => {
    const user = person();
    const record = { id: newRecordId(), rights_mode: "users", created_by: "999", RBAC: { users: [{ id: 1, rights: "write" }] } };
    await expect(checkRecordAccess(record as any, "read", user)).resolves.toBe(false);
  });
});
