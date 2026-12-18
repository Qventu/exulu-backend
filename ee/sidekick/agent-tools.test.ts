import { parse } from "graphql";
import { parseKbEditorConfig } from "@SRC/templates/tools/kb-editor-config";
import {
  CREATE_AGENT,
  createSidekickAgentTools,
  GET_AGENT_EDITOR,
  HIDDEN_PARTS_MESSAGE,
  UPDATE_AGENT_EDITOR,
  type SidekickChangeOutput,
} from "./agent-tools";

const user = { id: 7, email: "a@example.com" };

type Call = { source: string; variables?: Record<string, unknown> };

/** A stub `run` that answers by operation and records every call. */
const stubRun = (handlers: {
  read?: () => unknown;
  create?: () => unknown;
  update?: () => unknown;
  catalog?: () => unknown;
  contexts?: () => unknown;
  variable?: () => unknown;
}) => {
  const calls: Call[] = [];
  const run = jest.fn(async (_user: unknown, source: string, variables?: Record<string, unknown>) => {
    calls.push({ source, variables });
    if (source.includes("variablesPagination")) return (handlers.variable?.() ?? { data: { variablesPagination: { items: [] } } }) as any;
    if (source.includes("agentsCreateOne")) return (handlers.create?.() ?? { data: null }) as any;
    if (source.includes("agentsUpdateOneById")) return (handlers.update?.() ?? { data: { agentsUpdateOneById: { item: { id: "a1" } } } }) as any;
    if (source.includes("agentById")) return (handlers.read?.() ?? { data: { agentById: null } }) as any;
    if (source.includes("tools(") && handlers.catalog) return handlers.catalog() as any;
    if (source.includes("contexts {") && handlers.contexts) return handlers.contexts() as any;
    return { data: null } as any;
  });
  const mutations = () => calls.filter((c) => c.source.trimStart().startsWith("mutation"));
  return { run, calls, mutations };
};

/** Fails the test if a tool reaches the stored-tools lookup it was not given. */
const noLookup = async (): Promise<string[]> => {
  throw new Error("unexpected stored-tools lookup");
};

const tools = (deps: Parameters<typeof createSidekickAgentTools>[0]) => {
  const list = createSidekickAgentTools({ readStoredToolIds: noLookup, ...deps });
  const byId = (id: string) => list.find((t) => t.id === id)!;
  return { create: byId("sidekick_agent_create"), update: byId("sidekick_agent_update") };
};

const exec = (tool: any, params: Record<string, unknown>) =>
  tool.tool.execute({ user, ...params }, {}) as Promise<SidekickChangeOutput>;

/** The catalogue as the tools query returns it, with the knowledge base editor's picker entry. */
const kbCatalog = () => ({
  data: {
    tools: {
      items: [
        {
          id: "knowledge_base_editor",
          name: "Knowledge base editor",
          category: "default",
          type: "function",
          config: [
            { name: "knowledge_bases", type: "json", description: "…" },
            { name: "skip_approval", type: "boolean", default: false, description: "…" },
          ],
        },
      ],
    },
  },
});
const kbContexts = () => ({ data: { contexts: { items: [{ id: "leads" }, { id: "faq" }] } } });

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

  it("a knowledge_editor change adds the configured entry and sends it through the update mutation", async () => {
    const stub = stubRun({
      read: () => ({ data: { agentById: { id: "a1", name: "Helper", tools: [] } } }),
      catalog: kbCatalog,
      contexts: kbContexts,
    });
    const { update } = tools({ run: stub.run, readStoredToolIds: async () => [] });
    const contexts = { leads: { create: true, update: true }, faq: { create: false, update: false } };
    const out = await exec(update, { agentId: "a1", changes: { knowledge_editor: { contexts, skip_approval: false } } });
    expect(out).toMatchObject({ type: "sidekick_changed", changed: ["knowledge_editor"] });
    const [mutation] = stub.mutations();
    const sent = JSON.parse(String(mutation?.variables?.tools));
    expect(sent).toEqual([
      {
        id: "knowledge_base_editor",
        type: "function",
        name: "Knowledge base editor",
        config: [
          { name: "knowledge_bases", variable: '{"leads":{"create":true,"update":true}}', type: "json" },
          { name: "skip_approval", variable: "false", type: "boolean" },
        ],
      },
    ]);
    expect(parseKbEditorConfig(String(mutation?.variables?.tools))).toEqual({
      enabled: true,
      knowledgeBases: { leads: { create: true, update: true } },
      skipApproval: false,
    });
  });

  it("a knowledge_editor change naming a knowledge base the user cannot see sends no mutation", async () => {
    const stub = stubRun({
      read: () => ({ data: { agentById: { id: "a1", name: "Helper", tools: [] } } }),
      catalog: kbCatalog,
      contexts: kbContexts,
    });
    const { update } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", changes: { knowledge_editor: { contexts: { secret: { create: true, update: false } } } } });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("secret");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("returns sidekick_error for an undeclared knowledge setting and sends no mutation", async () => {
    const stub = stubRun({ read: () => ({ data: { agentById: { id: "a1", name: "Helper", tools: [] } } }) });
    const { update } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", changes: { knowledge: { settings: { engine: "v2" } } } });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toMatch(/engine/);
    expect(stub.mutations()).toHaveLength(0);
  });

  describe("parts the user cannot see", () => {
    const perplexity = { id: "perplexity", type: "function", name: "Perplexity", config: [] };
    // The hydrated read: the sub-agent "hidden-agent" is left out for this user.
    const readAgent = () => ({ data: { agentById: { id: "a1", name: "Helper", tools: [perplexity] } } });

    it("a stored tool id missing from the read gives sidekick_error and sends no mutation", async () => {
      const stub = stubRun({ read: readAgent });
      const readStoredToolIds = jest.fn(async () => ["perplexity", "hidden-agent"]);
      const { update } = tools({ run: stub.run, readStoredToolIds });
      const out = await exec(update, { agentId: "a1", changes: { tools: { disable: ["perplexity"] } } });
      expect(out).toEqual({ type: "sidekick_error", result: HIDDEN_PARTS_MESSAGE });
      expect(readStoredToolIds).toHaveBeenCalledWith("a1");
      expect(stub.mutations()).toHaveLength(0);
    });

    it("a knowledge change on such an agent is refused the same way", async () => {
      const stub = stubRun({ read: readAgent });
      const { update } = tools({ run: stub.run, readStoredToolIds: async () => ["perplexity", "hidden-agent"] });
      const out = await exec(update, { agentId: "a1", changes: { knowledge: { settings: { logging: true } } } });
      expect(out).toEqual({ type: "sidekick_error", result: HIDDEN_PARTS_MESSAGE });
      expect(stub.mutations()).toHaveLength(0);
    });

    it("when every stored id is in the read, the change goes through", async () => {
      const stub = stubRun({ read: readAgent });
      const { update } = tools({ run: stub.run, readStoredToolIds: async () => ["perplexity"] });
      const out = await exec(update, { agentId: "a1", changes: { tools: { disable: ["perplexity"] } } });
      expect(out).toMatchObject({ type: "sidekick_changed", changed: ["tools"] });
      const [mutation] = stub.mutations();
      expect(mutation?.variables).toEqual({ id: "a1", tools: "[]" });
    });

    it("a knowledge_editor change on such an agent is refused the same way", async () => {
      const stub = stubRun({ read: readAgent, catalog: kbCatalog, contexts: kbContexts });
      const { update } = tools({ run: stub.run, readStoredToolIds: async () => ["perplexity", "hidden-agent"] });
      const out = await exec(update, { agentId: "a1", changes: { knowledge_editor: { contexts: { leads: { create: true, update: true } } } } });
      expect(out).toEqual({ type: "sidekick_error", result: HIDDEN_PARTS_MESSAGE });
      expect(stub.mutations()).toHaveLength(0);
    });

    it("a patch without tools does not run the lookup", async () => {
      const stub = stubRun({ read: readAgent });
      const readStoredToolIds = jest.fn(async () => ["perplexity", "hidden-agent"]);
      const { update } = tools({ run: stub.run, readStoredToolIds });
      const out = await exec(update, { agentId: "a1", changes: { instructions: "Be brief." } });
      expect(out.type).toBe("sidekick_changed");
      expect(readStoredToolIds).not.toHaveBeenCalled();
    });
  });

  it("an access change sends the existing team grants back unchanged", async () => {
    const stub = stubRun({
      read: () => ({
        data: {
          agentById: {
            id: "a1",
            name: "Helper",
            rights_mode: "users",
            RBAC: { type: "users", users: [{ id: "7", rights: "write" }], roles: [], teams: [{ id: "t1", rights: "read" }] },
          },
        },
      }),
    });
    const { update } = tools({ run: stub.run });
    await exec(update, { agentId: "a1", changes: { access: { rights_mode: "users", users: [{ id: "7", rights: "write" }, { id: "9", rights: "read" }] } } });
    const [mutation] = stub.mutations();
    expect(mutation?.variables?.RBAC).toEqual({
      users: [{ id: "7", rights: "write" }, { id: "9", rights: "read" }],
      roles: [],
      teams: [{ id: "t1", rights: "read" }],
    });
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
    it("is true for knowledge_editor.skip_approval: true even when both allow keys are present", () => {
      const { update } = tools({ approvedTools: both });
      expect(
        update.alwaysAskWhen?.({ agentId: "a1", changes: { knowledge_editor: { contexts: {}, skip_approval: true } } }),
      ).toBe(true);
    });
    it("is true for a knowledge_editor change that grants a write, even when both allow keys are present", () => {
      const { update } = tools({ approvedTools: both });
      expect(
        update.alwaysAskWhen?.({ agentId: "a1", changes: { knowledge_editor: { contexts: { leads: { create: false, update: true } } } } }),
      ).toBe(true);
    });
    it("is false for a remove-only knowledge_editor change when the scoped key is present", () => {
      const { update } = tools({ approvedTools: ["tool-sidekick_agent_update:a1"] });
      expect(
        update.alwaysAskWhen?.({
          agentId: "a1",
          changes: { knowledge_editor: { contexts: { leads: { create: false, update: false } }, skip_approval: false } },
        }),
      ).toBe(false);
    });
    it("is true for skip_approval: true alone, even when both allow keys are present", () => {
      const { update } = tools({ approvedTools: both });
      expect(update.alwaysAskWhen?.({ agentId: "a1", changes: { knowledge_editor: { contexts: {}, skip_approval: true } } })).toBe(true);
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

  it("has no teams to carry: the create sends none, and a follow-up access change sends an empty team list", async () => {
    const stub = stubRun({
      create: () => ({ data: { agentsCreateOne: { item: { id: "new-1", name: "Helper" } } } }),
      read: () => ({
        data: {
          agentById: {
            id: "new-1",
            name: "Helper",
            rights_mode: "private",
            RBAC: { type: "private", users: [{ id: String(user.id), rights: "write" }], roles: [], teams: [] },
          },
        },
      }),
    });
    const { create } = tools({ run: stub.run });
    const out = await exec(create, { changes: { name: "Helper", access: { rights_mode: "users", users: [{ id: "9", rights: "read" }] } } });
    expect(out.type).toBe("sidekick_changed");
    const [created, updated] = stub.mutations();
    expect(created?.variables?.RBAC).toEqual({ users: [{ id: String(user.id), rights: "write" }], roles: [] });
    expect(updated?.variables?.RBAC).toEqual({
      users: [{ id: "9", rights: "read" }, { id: String(user.id), rights: "write" }],
      roles: [],
      teams: [],
    });
  });

  it("does not run the stored-tools lookup when the new agent gets tools", async () => {
    const readStoredToolIds = jest.fn(async () => ["hidden-agent"]);
    const calls: Call[] = [];
    const run = jest.fn(async (_user: unknown, source: string, variables?: Record<string, unknown>) => {
      calls.push({ source, variables });
      if (source.includes("agentsCreateOne")) return { data: { agentsCreateOne: { item: { id: "new-1", name: "Helper" } } } } as any;
      if (source.includes("agentsUpdateOneById")) return { data: { agentsUpdateOneById: { item: { id: "new-1" } } } } as any;
      if (source.includes("agentById")) return { data: { agentById: { id: "new-1", name: "Helper", tools: [] } } } as any;
      if (source.includes("tools(")) {
        return { data: { tools: { items: [{ id: "perplexity", name: "Perplexity", category: "web", type: "function", config: [] }] } } } as any;
      }
      return { data: null } as any;
    });
    const { create } = tools({ run, readStoredToolIds });
    const out = await exec(create, { changes: { name: "Helper", tools: { enable: ["perplexity"] } } });
    expect(out).toMatchObject({ type: "sidekick_changed", action: "created", changed: ["name", "tools"] });
    expect(readStoredToolIds).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.source.includes("agentsUpdateOneById"))).toHaveLength(1);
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

  it("the agent read selects the team grants", () => {
    expect(GET_AGENT_EDITOR.replace(/\s+/g, " ")).toContain("teams { id rights }");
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
    [{ knowledge_editor: { contexts: {}, foo: 1 } }, "knowledge_editor.foo"],
    [{ knowledge_editor: { contexts: { leads: { create: true, update: true, delete: true } } } }, "knowledge_editor.contexts.leads.delete"],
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

  it("a declared knowledge.settings key passes the record walk", async () => {
    const stub = stubRun({ read: () => ({ data: { agentById: { id: "a1", name: "Helper", tools: [] } } }) });
    const { update } = tools({ run: stub.run, readStoredToolIds: async () => [] });
    const out = await exec(update, { agentId: "a1", changes: { knowledge: { settings: { logging: true } } } });
    expect(out).toMatchObject({ type: "sidekick_changed", changed: ["knowledge"] });
  });

  it("knowledge_editor.contexts takes context ids as free keys", async () => {
    const stub = stubRun({
      read: () => ({ data: { agentById: { id: "a1", name: "Helper", tools: [] } } }),
      catalog: kbCatalog,
      contexts: kbContexts,
    });
    const { update } = tools({ run: stub.run, readStoredToolIds: async () => [] });
    const out = await exec(update, { agentId: "a1", changes: { knowledge_editor: { contexts: { leads: { create: true, update: false } } } } });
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

describe("tools.web_search", () => {
  const searchCatalog = () => ({
    data: {
      tools: {
        items: [
          {
            id: "internet_search",
            name: "Internet Search",
            category: "internet_search",
            type: "web_search",
            config: [
              { name: "provider", type: "string" },
              { name: "api_key", type: "variable" },
              { name: "automatic_web_search", type: "boolean" },
              { name: "search_domain_filter", type: "string" },
            ],
          },
        ],
      },
    },
  });
  const reader = { ...user, role: { id: "r1", variables: "read" } };
  const noRight = { ...user, role: { id: "r2", variables: undefined } };
  const changes = { tools: { enable: ["internet_search"], web_search: { provider: "brave", variable: "search_key" } } };
  const found = () => ({ data: { variablesPagination: { items: [{ id: "v1", name: "search_key" }] } } });
  const agent = () => ({ data: { agentById: { id: "a1", name: "Helper", tools: [] } } });

  it("looks the variable up as the acting user and sends the stored rows", async () => {
    const stub = stubRun({ read: agent, catalog: searchCatalog, variable: found });
    const { update } = tools({ run: stub.run, readStoredToolIds: async () => [] });
    const out = await exec(update, { agentId: "a1", user: reader, changes });
    expect(out.type).toBe("sidekick_changed");
    expect(stub.run.mock.calls.find((c) => String(c[1]).includes("variablesPagination"))?.[0]).toBe(reader);
    const sent = JSON.parse(String(stub.mutations()[0]?.variables?.tools));
    expect(sent[0].config.slice(0, 2)).toEqual([
      { name: "provider", type: "string", variable: "brave" },
      { name: "api_key", type: "variable", variable: "search_key" },
    ]);
  });

  it("a key lookup that throws answers sidekick_error and nothing is sent", async () => {
    const stub = stubRun({ read: agent, catalog: searchCatalog });
    stub.run.mockImplementation(async (_u: unknown, source: string) => {
      if (source.includes("variablesPagination")) throw new Error("db down: SECRET-DETAIL");
      if (source.includes("agentById")) return agent() as any;
      if (source.includes("tools(")) return searchCatalog() as any;
      return { data: null } as any;
    });
    const { update } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", user: reader, changes });
    expect(out).toEqual({ type: "sidekick_error", result: "The stored keys could not be checked. Try again." });
    expect(stub.mutations()).toHaveLength(0);
  });

  it("a variable that does not exist is refused and nothing is sent", async () => {
    const stub = stubRun({ read: agent, catalog: searchCatalog });
    const { update } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", user: reader, changes });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain('There is no variable named "search_key"');
    expect(stub.mutations()).toHaveLength(0);
  });

  it("a user without the variables read right gets sidekick_no_access for the web_search part", async () => {
    const stub = stubRun({ read: agent, catalog: searchCatalog, variable: found });
    const { update } = tools({ run: stub.run });
    const out = await exec(update, { agentId: "a1", user: noRight, changes });
    expect(out).toEqual({
      type: "sidekick_no_access",
      result:
        "You cannot use stored keys on this instance. A person whose role may see variables, or a super admin, can set up web search for this agent.",
    });
    expect(stub.mutations()).toHaveLength(0);
  });

  it("create checks the variable before creating anything", async () => {
    const stub = stubRun({ catalog: searchCatalog });
    const { create } = tools({ run: stub.run });
    const out = await exec(create, { user: reader, changes: { name: "N", ...changes } });
    expect(out.type).toBe("sidekick_error");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("create with the variable found stores the provider and api_key rows", async () => {
    const created = { data: { agentsCreateOne: { item: { id: "new-1", name: "N" } } } };
    const stub = stubRun({
      create: () => created,
      read: () => ({ data: { agentById: { id: "new-1", name: "N", tools: [] } } }),
      catalog: searchCatalog,
      variable: found,
    });
    const { create } = tools({ run: stub.run });
    const out = await exec(create, { user: reader, changes: { name: "N", ...changes } });
    expect(out.type).toBe("sidekick_changed");
    const update = stub.mutations().find((m) => m.variables?.tools);
    const sent = JSON.parse(String(update?.variables?.tools));
    expect(sent[0].config.slice(0, 2)).toEqual([
      { name: "provider", type: "string", variable: "brave" },
      { name: "api_key", type: "variable", variable: "search_key" },
    ]);
  });

  it("the hidden-entries guard still applies", async () => {
    const stub = stubRun({ read: agent, catalog: searchCatalog, variable: found });
    const { update } = tools({ run: stub.run, readStoredToolIds: async () => ["secret_sub_agent"] });
    const out = await exec(update, { agentId: "a1", user: reader, changes });
    expect(out).toEqual({ type: "sidekick_error", result: HIDDEN_PARTS_MESSAGE });
  });

  it("web_search is not an unknown key and does not force an always-ask", () => {
    const { update } = tools({ run: stubRun({}).run, approvedTools: ["tool-sidekick_agent_update:a1"] });
    expect((update as any).alwaysAskWhen({ agentId: "a1", changes })).toBe(false);
  });
});
