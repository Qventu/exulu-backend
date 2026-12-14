import { agentAccessPreview, mayConfigureAgent } from "./agent-access-preview";
const agent = { id: "a", name: "A", active: true, rights_mode: "roles", created_by: 1 };
const user = { id: 3, role: { id: "r", agents: "write" }, team: { id: "t" } } as any;
const grant = {
  target_resource_id: "a",
  access_type: "Role",
  role_id: "r",
  team_id: null,
  user_id: null,
};
it("prevents checking another user without admin access", async () => {
  const db = jest.fn() as any;
  await expect(agentAccessPreview(db, user, { userId: "1" })).rejects.toThrow(
    "Super administrator",
  );
  await expect(
    agentAccessPreview(db, { ...user, super_admin: true, type: "api" }, { userId: "1" }),
  ).rejects.toThrow();
  expect(db).not.toHaveBeenCalled();
});
it("requires both agent write and a matching object grant", () => {
  expect(mayConfigureAgent(user, agent, [])).toBe(false);
  expect(mayConfigureAgent(user, agent, [grant])).toBe(true);
  expect(mayConfigureAgent(user, agent, [{ ...grant, target_resource_id: "b" }])).toBe(false);
  expect(mayConfigureAgent({ ...user, role: { agents: "read", id: "r" } }, agent, [grant])).toBe(
    false,
  );
  expect(mayConfigureAgent(user, { ...agent, rights_mode: "users" }, [grant])).toBe(false);
  expect(mayConfigureAgent(user, { ...agent, created_by: 3 }, [])).toBe(true);
  expect(mayConfigureAgent(user, { ...agent, rights_mode: "public" }, [])).toBe(true);
});
