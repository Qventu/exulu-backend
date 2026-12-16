import { parse } from "graphql";
import { CREATE_AGENT, createSidekickAgentTools, GET_AGENT_EDITOR, UPDATE_AGENT_EDITOR, type SidekickChangeOutput } from "./agent-tools";

const user = { id: 7, email: "a@example.com" };

type Call = { source: string; variables?: Record<string, unknown> };

/** A stub `run` that answers by operation and records every call. */
const stubRun = (handlers: {
  read?: () => unknown;
  create?: () => unknown;
  update?: () => unknown;
}) => {
  const calls: Call[] = [];
  const run = jest.fn(async (_user: unknown, source: string, variables?: Record<string, unknown>) => {
    calls.push({ source, variables });
    if (source.includes("agentsCreateOne")) return (handlers.create?.() ?? { data: null }) as any;
    if (source.includes("agentsUpdateOneById")) return (handlers.update?.() ?? { data: { agentsUpdateOneById: { item: { id: "a1" } } } }) as any;
    if (source.includes("agentById")) return (handlers.read?.() ?? { data: { agentById: null } }) as any;
    return { data: null } as any;
  });
  const mutations = () => calls.filter((c) => c.source.trimStart().startsWith("mutation"));
  return { run, calls, mutations };
};

const tools = (deps: Parameters<typeof createSidekickAgentTools>[0]) => {
  const list = createSidekickAgentTools(deps);
  const byId = (id: string) => list.find((t) => t.id === id)!;
  return { create: byId("sidekick_agent_create"), update: byId("sidekick_agent_update") };
};

const exec = (tool: any, params: Record<string, unknown>) =>
  tool.tool.execute({ user, ...params }, {}) as Promise<SidekickChangeOutput>;

describe("sidekick_agent_update", () => {
  it("returns sidekick_no_access when the read finds no agent, and sends no mutation", async () => {
    const stub = stubRun({ read: () => ({ data: { agentById: null } }) });
    const { update } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", changes: { instructions: "x" } });
    expect(out.type).toBe("sidekick_no_access");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("applies the change to the agent as it is now and sends only the patch", async () => {
    // The model saw instructions "A"; meanwhile someone saved "B".
    const stub = stubRun({
      read: () => ({ data: { agentById: { id: "a1", name: "Helper", instructions: "B", description: "old" } } }),
    });
    const { update } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", changes: { description: "new" } });
    const [mutation] = stub.mutations();
    expect(mutation?.variables).toEqual({ id: "a1", description: "new" });
    expect(mutation?.variables).not.toHaveProperty("instructions");
    expect(out).toEqual({
      type: "sidekick_changed",
      action: "updated",
      resource: { type: "agent", id: "a1", label: "Helper" },
      changed: ["description"],
      result: expect.any(String),
    });
  });

  it("refuses with sidekick_blocked_unsaved when the agent has unsaved edits on screen", async () => {
    const stub = stubRun({ read: () => ({ data: { agentById: { id: "a1", name: "Helper" } } }) });
    const { update } = tools({ run: stub.run, context: { route: "/agents/edit/a1", dirty: [{ type: "agent", id: "a1" }] } });
    const out = await exec(update, { agentId: "a1", changes: { instructions: "x" } });
    expect(out).toEqual({
      type: "sidekick_blocked_unsaved",
      resource: { type: "agent", id: "a1" },
      result: expect.any(String),
    });
    expect(stub.mutations()).toHaveLength(0);
  });

  it("returns sidekick_error with the first message when the mutation fails", async () => {
    const stub = stubRun({
      read: () => ({ data: { agentById: { id: "a1", name: "Helper", instructions: "A" } } }),
      update: () => ({ data: null, errors: [{ message: "Validation failed: bad value" }, { message: "second" }] }),
    });
    const { update } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", changes: { instructions: "x" } });
    expect(out).toEqual({ type: "sidekick_error", result: "Validation failed: bad value" });
  });

  it("returns sidekick_error for an undeclared knowledge setting and sends no mutation", async () => {
    const stub = stubRun({ read: () => ({ data: { agentById: { id: "a1", name: "Helper", tools: [] } } }) });
    const { update } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", changes: { knowledge: { settings: { engine: "v2" } } } });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toMatch(/engine/);
    expect(stub.mutations()).toHaveLength(0);
  });

  describe("alwaysAskWhen", () => {
    const both = ["tool-sidekick_agent_update", "tool-sidekick_agent_update:a1"];
    it("is true for an access change even when both allow keys are present", () => {
      const { update } = tools({ approvedTools: both });
      expect(update.alwaysAskWhen?.({ agentId: "a1", changes: { access: { rights_mode: "public" } } })).toBe(true);
    });
    it("is true when only the unscoped key is present", () => {
      const { update } = tools({ approvedTools: ["tool-sidekick_agent_update"] });
      expect(update.alwaysAskWhen?.({ agentId: "a1", changes: { instructions: "x" } })).toBe(true);
    });
    it("is false for an instructions change with the scoped key present", () => {
      const { update } = tools({ approvedTools: ["tool-sidekick_agent_update:a1"] });
      expect(update.alwaysAskWhen?.({ agentId: "a1", changes: { instructions: "x" } })).toBe(false);
    });
    it("is true for another agent than the allowed one", () => {
      const { update } = tools({ approvedTools: both });
      expect(update.alwaysAskWhen?.({ agentId: "a2", changes: { instructions: "x" } })).toBe(true);
    });
  });

  it("both tools need approval and create always asks", () => {
    const { create, update } = tools({});
    expect(update.needsApproval).toBe(true);
    expect(create.needsApproval).toBe(true);
    expect(create.alwaysAskWhen?.({ changes: { name: "x" } })).toBe(true);
  });
});

describe("sidekick_agent_create", () => {
  it("creates a private agent with a write grant for the creator", async () => {
    const stub = stubRun({ create: () => ({ data: { agentsCreateOne: { item: { id: "new-1", name: "Helper" } } } }) });
    const { create } = tools({ run: stub.run });
    const out = await exec(create, { changes: { name: "Helper" } });
    const [mutation] = stub.mutations();
    expect(mutation?.variables).toMatchObject({
      name: "Helper",
      rights_mode: "private",
      RBAC: { users: [{ id: String(user.id), rights: "write" }] },
    });
    expect(out).toMatchObject({
      type: "sidekick_changed",
      action: "created",
      resource: { type: "agent", id: "new-1", label: "Helper" },
    });
  });

  it("applies the remaining changes to the new agent through the update mutation", async () => {
    const stub = stubRun({
      create: () => ({ data: { agentsCreateOne: { item: { id: "new-1", name: "Helper" } } } }),
      read: () => ({ data: { agentById: { id: "new-1", name: "Helper", instructions: "", tools: [], skills: [] } } }),
    });
    const { create } = tools({ run: stub.run });
    const out = await exec(create, { changes: { name: "Helper", instructions: "Be brief." } });
    const mutations = stub.mutations();
    expect(mutations).toHaveLength(2);
    expect(mutations[1]?.variables).toEqual({ id: "new-1", instructions: "Be brief." });
    expect(out.type === "sidekick_changed" && out.changed).toEqual(["name", "instructions"]);
  });

  it("returns sidekick_error with the first message when the create fails", async () => {
    const stub = stubRun({ create: () => ({ data: null, errors: [{ message: "Name taken" }] }) });
    const { create } = tools({ run: stub.run });
    expect(await exec(create, { changes: { name: "Helper" } })).toEqual({ type: "sidekick_error", result: "Name taken" });
  });

  it("requires a name", async () => {
    const stub = stubRun({});
    const { create } = tools({ run: stub.run });
    const out = await exec(create, { changes: { instructions: "x" } });
    expect(out.type).toBe("sidekick_error");
    expect(stub.mutations()).toHaveLength(0);
  });
});

describe("documents and access mapping", () => {
  it("the copied editor documents are valid GraphQL", () => {
    for (const doc of [GET_AGENT_EDITOR, UPDATE_AGENT_EDITOR, CREATE_AGENT]) expect(() => parse(doc)).not.toThrow();
  });

  // The messages validateWriteAccess throws in src/graphql/mutations/index.ts.
  it.each([
    ["Insufficient permissions to edit this record", "sidekick_no_access"],
    ["Insufficient user permissions to edit this record", "sidekick_no_access"],
    ["Insufficient role permissions to edit this record", "sidekick_no_access"],
    ["Insufficient team permissions to edit this record", "sidekick_no_access"],
    ["Only the owners of a public skill can change it.", "sidekick_no_access"],
    ["Only the creator can edit this private record", "sidekick_no_access"],
    ["Access control error: no role found for current user or no access to entity type.", "sidekick_no_access"],
    ["Record not found", "sidekick_error"],
  ])("maps the mutation error %j to %s", async (message, type) => {
    const stub = stubRun({
      read: () => ({ data: { agentById: { id: "a1", name: "Helper", instructions: "A" } } }),
      update: () => ({ data: null, errors: [{ message }] }),
    });
    const { update } = tools({ run: stub.run });
    expect(await exec(update, { agentId: "a1", changes: { instructions: "x" } })).toEqual({ type, result: message });
  });

  it.each([
    [{ guest_access: { enabled: true, password: "pw" } }, "guest_access.password"],
    [{ knowledge: { foo: 1 } }, "knowledge.foo"],
    [{ access: { rights_mode: "users", teams: [] } }, "access.teams"],
    [{ knowledge: { glossary: [{ term: "a", meaning: "b", note: "c" }] } }, "knowledge.glossary[0].note"],
  ])("rejects an unknown nested key %j, naming its path", async (changes, path) => {
    const stub = stubRun({ read: () => ({ data: { agentById: { id: "a1", name: "Helper" } } }) });
    const { update, create } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", changes });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain(path);
    const created = await exec(create, { changes: { name: "N", ...changes } });
    expect(created.type).toBe("sidekick_error");
    expect(stub.calls).toHaveLength(0);
  });

  it("free-key records (knowledge.settings, memory.config) are not reported as unknown keys", async () => {
    const stub = stubRun({ read: () => ({ data: { agentById: { id: "a1", name: "Helper", memory: "m1", memory_config: {} } } }) });
    const { update } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", changes: { memory: { context: "m1", config: { visibility: "ask" } } } });
    expect(out.type).toBe("sidekick_changed");
  });

  it("an unreadable skill gives sidekick_no_access and no mutation", async () => {
    const stub = stubRun({ read: () => ({ data: { agentById: { id: "a1", name: "Helper", skills: [] } } }) });
    const { update } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", changes: { skills: { attach: ["s9"] } } });
    expect(out.type).toBe("sidekick_no_access");
    expect(stub.mutations()).toHaveLength(0);
  });
});
