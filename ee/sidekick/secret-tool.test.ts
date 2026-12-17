jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn(async () => ({ db: { marker: "db" } })) }));

import type { User } from "@EXULU_TYPES/models/user";

import { createSidekickSecretTool } from "./secret-tool";

const makeUser = (variables?: "read" | "write", extra: Partial<User> = {}): User =>
  ({ id: 7, email: "a@example.com", role: { id: "r", name: "editor", agents: "write", ...(variables ? { variables } : {}) }, ...extra }) as User;

const opts = { toolCallId: "call-9", messages: [] };
const input = { purpose: "Web search", suggested_name: "TAVILY_KEY" };

describe("sidekick_request_secret", () => {
  it("needs approval for a user with the variables write right", async () => {
    const tool = createSidekickSecretTool({ user: makeUser("write") });
    expect(tool.needsApproval).toBe(true);
    expect(await tool.needsApprovalFn!(input, opts)).toBe(true);
    expect(await createSidekickSecretTool({ user: makeUser("read", { super_admin: true }) }).needsApprovalFn!(input, opts)).toBe(true);
  });

  it("needs approval for a read-only user only when existing_variable_ok is true", async () => {
    const tool = createSidekickSecretTool({ user: makeUser("read") });
    expect(await tool.needsApprovalFn!(input, opts)).toBe(false);
    expect(await tool.needsApprovalFn!({ ...input, existing_variable_ok: false }, opts)).toBe(false);
    expect(await tool.needsApprovalFn!({ ...input, existing_variable_ok: true }, opts)).toBe(true);
  });

  it("gives the same answer before and after the call is answered", async () => {
    const tool = createSidekickSecretTool({ user: makeUser("write") });
    const answered = [
      { role: "assistant", content: [{ type: "tool-approval-request", approvalId: "a", toolCallId: "call-9" }] },
      { role: "tool", content: [{ type: "tool-approval-response", approvalId: "a", approved: true }] },
    ];
    expect(await tool.needsApprovalFn!(input, { toolCallId: "call-9", messages: answered })).toBe(true);
  });

  it("needs no approval and answers sidekick_no_access for a user without either right", async () => {
    for (const user of [makeUser(), undefined]) {
      const tool = createSidekickSecretTool({ user });
      expect(await tool.needsApprovalFn!({ ...input, existing_variable_ok: true }, opts)).toBe(false);
      const out: any = await tool.tool.execute!({ ...input, user, sessionID: "s1" }, opts);
      expect(out.type).toBe("sidekick_no_access");
      expect(out.result).toBe(
        "You cannot store keys on this instance. A person whose role may manage variables, or a super admin, can do this in their own Sidekick chat.",
      );
    }
    const readOnly: any = await createSidekickSecretTool({ user: makeUser("read") }).tool.execute!({ ...input, sessionID: "s1" }, opts);
    expect(readOnly.type).toBe("sidekick_no_access");
  });

  it("after approval it returns the receipt's variable and provider", async () => {
    const readReceipt = jest.fn(async () => ({ variable: "TAVILY_KEY", provider: "tavily" as const, at: "t" }));
    const tool = createSidekickSecretTool({ user: makeUser("write"), readReceipt });
    const out: any = await tool.tool.execute!({ ...input, sessionID: "sess-1" }, opts);
    expect(readReceipt).toHaveBeenCalledWith({ marker: "db" }, "sess-1", "call-9");
    expect(out).toEqual({
      type: "sidekick_secret_stored",
      stored: true,
      variable: "TAVILY_KEY",
      provider: "tavily",
      result: 'The key was stored as the variable "TAVILY_KEY". Provider: tavily.',
    });
  });

  it("omits the provider sentence when none was chosen", async () => {
    const tool = createSidekickSecretTool({ user: makeUser("write"), readReceipt: async () => ({ variable: "K_1", at: "t" }) });
    const out: any = await tool.tool.execute!({ ...input, sessionID: "s" }, opts);
    expect(out.result).toBe('The key was stored as the variable "K_1".');
    expect(out.provider).toBeUndefined();
  });

  it("approved without a receipt it returns stored: false", async () => {
    const tool = createSidekickSecretTool({ user: makeUser("write"), readReceipt: async () => undefined });
    const out: any = await tool.tool.execute!({ ...input, sessionID: "s" }, opts);
    expect(out).toEqual({
      type: "sidekick_secret_not_stored",
      stored: false,
      result: "The card was approved but no key was stored. Ask the person to try again.",
    });
    const noSession: any = await tool.tool.execute!({ ...input }, opts);
    expect(noSession.stored).toBe(false);
  });

  it("the input schema has no field named value, key, secret or token", () => {
    const tool = createSidekickSecretTool({ user: makeUser("write") });
    const shape = (tool.inputSchema as any).shape as Record<string, unknown>;
    expect(Object.keys(shape).sort()).toEqual(["existing_variable_ok", "provider_choices", "purpose", "suggested_name"]);
    for (const name of Object.keys(shape)) expect(name).not.toMatch(/^(value|key|secret|token)$/);
    expect(tool.inputSchema!.safeParse({ ...input, purpose: "x".repeat(301) }).success).toBe(false);
    expect(tool.inputSchema!.safeParse({ ...input, provider_choices: ["bing"] }).success).toBe(false);
  });
});
