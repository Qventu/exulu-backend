import { canUseSidekick, isSidekickAgentId, SIDEKICK_AGENT_ID } from "./access";
import type { User } from "@EXULU_TYPES/models/user";

const makeUser = (over: Partial<User> & { role?: Partial<User["role"]> } = {}): User => {
  const { role, ...rest } = over;
  return {
    id: 1,
    email: "a@example.com",
    role: { id: "r1", name: "editor", agents: "read", ...role } as User["role"],
    ...rest,
  } as User;
};

describe("canUseSidekick", () => {
  const original = process.env.EXULU_ENTERPRISE_LICENSE;
  beforeEach(() => {
    process.env.EXULU_ENTERPRISE_LICENSE = "EXULU_EE_test";
  });
  afterEach(() => {
    if (original === undefined) delete process.env.EXULU_ENTERPRISE_LICENSE;
    else process.env.EXULU_ENTERPRISE_LICENSE = original;
  });

  it("exposes the agent id", () => {
    expect(SIDEKICK_AGENT_ID).toBe("51dec1c0-0000-4000-8000-000000000001");
  });

  it("allows a super admin", () => {
    expect(canUseSidekick(makeUser({ super_admin: true }))).toBe(true);
  });

  it("allows a role with agents write", () => {
    expect(canUseSidekick(makeUser({ role: { agents: "write" } }))).toBe(true);
  });

  it("denies a role with agents read", () => {
    expect(canUseSidekick(makeUser({ role: { agents: "read" } }))).toBe(false);
  });

  it("denies an agents-scoped API key even with agents write", () => {
    expect(canUseSidekick(makeUser({ scope_mode: "agents", role: { agents: "write" } }))).toBe(false);
  });

  it("denies the external role even with agents write", () => {
    expect(canUseSidekick(makeUser({ role: { name: "external", agents: "write" } }))).toBe(false);
  });

  it("denies an undefined user", () => {
    expect(canUseSidekick(undefined)).toBe(false);
  });

  it("denies a super admin when the licence is unset", () => {
    delete process.env.EXULU_ENTERPRISE_LICENSE;
    expect(canUseSidekick(makeUser({ super_admin: true }))).toBe(false);
  });
});

describe("isSidekickAgentId", () => {
  it("matches the id in lower, upper and mixed case", () => {
    expect(isSidekickAgentId(SIDEKICK_AGENT_ID)).toBe(true);
    expect(isSidekickAgentId(SIDEKICK_AGENT_ID.toUpperCase())).toBe(true);
    expect(isSidekickAgentId("51DEC1c0-0000-4000-8000-000000000001")).toBe(true);
  });

  it("is false for other ids and non-strings", () => {
    expect(isSidekickAgentId("11111111-1111-4111-8111-111111111111")).toBe(false);
    expect(isSidekickAgentId(` ${SIDEKICK_AGENT_ID}`)).toBe(false);
    for (const value of [undefined, null, 1, {}]) expect(isSidekickAgentId(value)).toBe(false);
  });
});
