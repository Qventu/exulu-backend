import { parseKbEditorConfig } from "@SRC/templates/tools/kb-editor-config";
import {
  agentChangesSchema,
  applyAgentChanges,
  grantsKnowledgeWrite,
  touchesAccess,
  touchesUnattendedWrite,
  type AgentChangeRefs,
  type AgentChanges,
  type AgentToolEntry,
} from "./agent-changes";

const searchEntry = (config: Array<{ name: string; variable: string; type: string }>) => ({
  id: "agentic_context_search",
  type: "context",
  name: "Context Search",
  config,
});

const findSearch = (tools: any[]) => tools.find((t) => t.id === "agentic_context_search");
const row = (entry: any, name: string) => entry.config.find((c: any) => c.name === name);

describe("applyAgentChanges", () => {
  it("an instructions change patches only instructions", () => {
    const current = { id: "a1", name: "A", instructions: "old", description: "d" };
    const out = applyAgentChanges(current, { instructions: "new" });
    expect(out.patch).toEqual({ instructions: "new" });
    expect(out.changed).toEqual(["instructions"]);
  });

  it("the same value as current gives an empty patch", () => {
    const current = { id: "a1", name: "A", instructions: "same" };
    const out = applyAgentChanges(current, { instructions: "same", name: "A" });
    expect(out.patch).toEqual({});
    expect(out.changed).toEqual([]);
  });

  it("a glossary keeps the other rows of the search entry and lands in the vocabulary row", () => {
    const current = {
      id: "a1",
      tools: [
        searchEntry([
          { name: "reranker", variable: "cohere-rerank", type: "string" },
          { name: "vocabulary", variable: JSON.stringify({ glossary: [], identifiers: [{ name: "x" }] }), type: "json" },
        ]),
        { id: "perplexity", type: "function", name: "Perplexity", config: [] },
      ],
    };
    const glossary = [{ term: "SLA", meaning: "service level agreement" }];
    const out = applyAgentChanges(current, { knowledge: { glossary } });
    const entry = findSearch(out.patch.tools);
    expect(row(entry, "reranker").variable).toBe("cohere-rerank");
    const vocabulary = JSON.parse(row(entry, "vocabulary").variable);
    expect(vocabulary.glossary).toEqual(glossary);
    expect(vocabulary.identifiers).toEqual([{ name: "x" }]);
    expect(out.patch.tools.map((t: any) => t.id)).toEqual(["agentic_context_search", "perplexity"]);
    expect(out.changed).toEqual(["knowledge"]);
  });

  it("knowledge.contexts creates the search entry when the agent has none", () => {
    const current = { id: "a1", tools: [] };
    const out = applyAgentChanges(current, { knowledge: { contexts: ["manuals"] } }, { contextIds: ["manuals", "faq"] });
    const entry = findSearch(out.patch.tools);
    expect(entry).toBeDefined();
    const kbs = JSON.parse(row(entry, "knowledge_bases").variable);
    expect(kbs.manuals.enabled).toBe(true);
    expect(kbs.faq.enabled).toBe(false);
    expect(out.changed).toEqual(["knowledge"]);
  });

  it("an undeclared knowledge setting throws an error naming the key", () => {
    expect(() => applyAgentChanges({ id: "a1", tools: [] }, { knowledge: { settings: { engine: "v2" } } })).toThrow(/engine/);
    expect(() => applyAgentChanges({ id: "a1", tools: [] }, { knowledge: { settings: { constructor: "x" } } })).toThrow(/constructor/);
  });

  it("knowledge.contexts leaves knowledge bases the user cannot see untouched", () => {
    const hidden = { enabled: true, kind: "records", instructions: "keep", overrides: {} };
    const current = {
      id: "a1",
      tools: [searchEntry([{ name: "knowledge_bases", variable: JSON.stringify({ secret: hidden, faq: { enabled: true } }), type: "json" }])],
    };
    const out = applyAgentChanges(current, { knowledge: { contexts: ["manuals"] } }, { contextIds: ["manuals", "faq"] });
    const kbs = JSON.parse(row(findSearch(out.patch.tools), "knowledge_bases").variable);
    expect(kbs.secret).toEqual(hidden);
    expect(kbs.faq.enabled).toBe(false);
    expect(kbs.manuals.enabled).toBe(true);
  });

  it("knowledge.contexts: [] is refused and points at tools.disable", () => {
    expect(agentChangesSchema.safeParse({ knowledge: { contexts: [] } }).success).toBe(false);
    expect(() => applyAgentChanges({ id: "a1", tools: [] }, { knowledge: { contexts: [] } })).toThrow(/agentic_context_search/);
  });

  it.each([
    ["tuning", { topK: 9 }],
    ["knowledge_bases", [{ id: "x" }]],
    ["vocabulary", { glossary: [] }],
  ])("a JSON setting row (%s) is refused, naming the key", (key, value) => {
    expect(() => applyAgentChanges({ id: "a1", tools: [] }, { knowledge: { settings: { [key]: value } } })).toThrow(
      new RegExp(`${key}.*cannot be changed through the Sidekick`),
    );
  });

  it("a declared knowledge setting is written to its row", () => {
    const out = applyAgentChanges({ id: "a1", tools: [] }, { knowledge: { settings: { reranker: "cohere", logging: true } } });
    const entry = findSearch(out.patch.tools);
    expect(row(entry, "reranker")).toEqual({ name: "reranker", variable: "cohere", type: "string" });
    expect(row(entry, "logging")).toEqual({ name: "logging", variable: "true", type: "boolean" });
  });

  it("tools.disable removes that entry and keeps the others", () => {
    const current = {
      id: "a1",
      tools: [
        { id: "perplexity", type: "function", name: "Perplexity", config: [] },
        { id: "internet_search", type: "function", name: "Web", config: [] },
      ],
    };
    const out = applyAgentChanges(current, { tools: { disable: ["perplexity"] } });
    expect(out.patch.tools).toEqual([{ id: "internet_search", type: "function", name: "Web", config: [] }]);
    expect(out.changed).toEqual(["tools"]);
  });

  it("tools.enable of an id already present is a no-op", () => {
    const current = { id: "a1", tools: [{ id: "perplexity", type: "function", name: "Perplexity", config: [] }] };
    const out = applyAgentChanges(current, { tools: { enable: ["perplexity"] } });
    expect(out.patch).toEqual({});
    expect(out.changed).toEqual([]);
  });

  it("skills.attach stores id and name from the refs", () => {
    const out = applyAgentChanges({ id: "a1", skills: [] }, { skills: { attach: ["s1"] } }, { skillNames: { s1: "Offers" } });
    expect(out.patch.skills).toEqual([{ id: "s1", name: "Offers" }]);
    expect(out.changed).toEqual(["skills"]);
  });

  it("refuses to switch on guest access whose stored mode is password", () => {
    const current = { id: "a1", guest_access: false, guest_auth_mode: "password" };
    expect(() => applyAgentChanges(current, { guest_access: { enabled: true } })).toThrow(/"public" or "email"/);
    expect(applyAgentChanges(current, { guest_access: { enabled: true, mode: "public" } }).patch).toEqual({
      guest_access: true,
      guest_auth_mode: "public",
    });
  });

  it("guest_access email maps to the sign-in mode", () => {
    const out = applyAgentChanges(
      { id: "a1", guest_access: false, guest_auth_mode: "public" },
      { guest_access: { enabled: true, mode: "email" } },
    );
    expect(out.patch).toEqual({ guest_access: true, guest_auth_mode: "regular" });
    expect(out.changed).toEqual(["guest_access"]);
  });
});

describe("applyAgentChanges access", () => {
  const current = {
    id: "a1",
    rights_mode: "users",
    RBAC: {
      type: "users",
      users: [{ id: "7", rights: "write" }],
      roles: [{ id: "r1", rights: "read" }],
      teams: [{ id: "t1", rights: "write" }],
    },
  };

  it("a users-only change keeps the roles and the teams", () => {
    const out = applyAgentChanges(current, {
      access: { rights_mode: "users", users: [{ id: "7", rights: "write" }, { id: "8", rights: "read" }] },
    });
    expect(out.patch.RBAC.users).toEqual([{ id: "7", rights: "write" }, { id: "8", rights: "read" }]);
    expect(out.patch.RBAC.roles).toEqual([{ id: "r1", rights: "read" }]);
    expect(out.patch.RBAC.teams).toEqual([{ id: "t1", rights: "write" }]);
    expect(out.changed).toEqual(["access"]);
  });

  it("a roles-only change keeps the users and the teams", () => {
    const out = applyAgentChanges(current, { access: { rights_mode: "roles", roles: [{ id: "r2", rights: "write" }] } });
    expect(out.patch.rights_mode).toBe("roles");
    expect(out.patch.RBAC.users).toEqual([{ id: "7", rights: "write" }]);
    expect(out.patch.RBAC.roles).toEqual([{ id: "r2", rights: "write" }]);
    expect(out.patch.RBAC.teams).toEqual([{ id: "t1", rights: "write" }]);
  });

  it("the RBAC patch has exactly users, roles and teams", () => {
    const out = applyAgentChanges(current, { access: { rights_mode: "users", users: [] } });
    expect(Object.keys(out.patch.RBAC).sort()).toEqual(["roles", "teams", "users"]);
  });

  it("an agent read without teams sends an empty team list", () => {
    const out = applyAgentChanges({ id: "a1", rights_mode: "private", RBAC: { users: [] } }, {
      access: { rights_mode: "users", users: [{ id: "7", rights: "write" }] },
    });
    expect(out.patch.RBAC).toEqual({ users: [{ id: "7", rights: "write" }], roles: [], teams: [] });
  });

  it("a rights_mode-only change sends no RBAC", () => {
    const out = applyAgentChanges(current, { access: { rights_mode: "public" } });
    expect(out.patch).toEqual({ rights_mode: "public" });
  });
});

describe("applyAgentChanges knowledge_editor", () => {
  // The catalogue entry as resolveRefs builds it from the tools query.
  const catalogEntry = (): AgentToolEntry => ({
    id: "knowledge_base_editor",
    type: "function",
    name: "Knowledge base editor",
    config: [
      { name: "knowledge_bases", variable: "", type: "json" },
      { name: "skip_approval", variable: "", type: "boolean" },
    ],
  });
  const refs = (contextIds = ["leads", "faq"]): AgentChangeRefs => ({ tools: { knowledge_base_editor: catalogEntry() }, contextIds });
  const findEditor = (tools: any[]) => tools.find((t) => t.id === "knowledge_base_editor");
  const editorEntry = (rows: Array<{ name: string; variable: string; type: string }>) => ({ ...catalogEntry(), config: rows });

  it("adds the entry to an agent without one, with the contexts as the editor writes them", () => {
    const out = applyAgentChanges({ id: "a1", tools: [] }, { knowledge_editor: { contexts: { leads: { create: true, update: true } } } }, refs());
    const entry = findEditor(out.patch.tools);
    expect(entry).toMatchObject({ id: "knowledge_base_editor", type: "function", name: "Knowledge base editor" });
    expect(row(entry, "knowledge_bases")).toEqual({ name: "knowledge_bases", variable: '{"leads":{"create":true,"update":true}}', type: "json" });
    expect(out.changed).toEqual(["knowledge_editor"]);
  });

  it("does not change the catalogue entry it clones", () => {
    const r = refs();
    applyAgentChanges({ id: "a1", tools: [] }, { knowledge_editor: { contexts: { leads: { create: true, update: false } }, skip_approval: true } }, r);
    expect(r.tools!.knowledge_base_editor).toEqual(catalogEntry());
  });

  it("drops a context whose create and update are both false", () => {
    const out = applyAgentChanges(
      { id: "a1", tools: [] },
      { knowledge_editor: { contexts: { leads: { create: true, update: false }, faq: { create: false, update: false } } } },
      refs(),
    );
    expect(row(findEditor(out.patch.tools), "knowledge_bases").variable).toBe('{"leads":{"create":true,"update":false}}');
  });

  it("skip_approval: true writes \"true\"; omitting it leaves a stored \"true\" untouched", () => {
    const written = applyAgentChanges({ id: "a1", tools: [] }, { knowledge_editor: { contexts: {}, skip_approval: true } }, refs());
    expect(row(findEditor(written.patch.tools), "skip_approval")).toEqual({ name: "skip_approval", variable: "true", type: "boolean" });

    const current = {
      id: "a1",
      tools: [editorEntry([
        { name: "knowledge_bases", variable: "{}", type: "json" },
        { name: "skip_approval", variable: "true", type: "boolean" },
      ])],
    };
    const out = applyAgentChanges(current, { knowledge_editor: { contexts: { faq: { create: false, update: true } } } }, refs());
    const entry = findEditor(out.patch.tools);
    expect(row(entry, "skip_approval").variable).toBe("true");
    expect(row(entry, "knowledge_bases").variable).toBe('{"faq":{"create":false,"update":true}}');
  });

  it("skip_approval: false writes \"false\"", () => {
    const current = { id: "a1", tools: [editorEntry([{ name: "skip_approval", variable: "true", type: "boolean" }])] };
    const out = applyAgentChanges(current, { knowledge_editor: { contexts: {}, skip_approval: false } }, refs());
    expect(row(findEditor(out.patch.tools), "skip_approval").variable).toBe("false");
  });

  it("keeps an unrelated row on the entry and the agent's other tools", () => {
    const perplexity = { id: "perplexity", type: "function", name: "Perplexity", config: [] };
    const current = {
      id: "a1",
      tools: [editorEntry([{ name: "note", variable: "keep me", type: "string" }]), perplexity],
    };
    const out = applyAgentChanges(current, { knowledge_editor: { contexts: { leads: { create: true, update: true } } } }, refs());
    const entry = findEditor(out.patch.tools);
    expect(row(entry, "note")).toEqual({ name: "note", variable: "keep me", type: "string" });
    expect(out.patch.tools.map((t: any) => t.id)).toEqual(["knowledge_base_editor", "perplexity"]);
  });

  it("reads the stored grants as the parser does: a row's value before its variable", () => {
    const stored = { name: "knowledge_bases", type: "json", value: '{"hidden":{"create":true,"update":false}}', variable: '{"stale":{"create":true,"update":true}}' };
    const current = { id: "a1", tools: [{ ...catalogEntry(), config: [stored] }] };
    expect(Object.keys(parseKbEditorConfig(current.tools as any).knowledgeBases)).toEqual(["hidden"]);
    const out = applyAgentChanges(current, { knowledge_editor: { contexts: { leads: { create: true, update: true } } } }, refs());
    const entry = findEditor(out.patch.tools);
    // The grant on a knowledge base the user cannot see is the one the agent has (from value), kept; the stale variable is not.
    expect(row(entry, "knowledge_bases")).toEqual({
      name: "knowledge_bases",
      type: "json",
      variable: '{"hidden":{"create":true,"update":false},"leads":{"create":true,"update":true}}',
    });
    expect(parseKbEditorConfig(out.patch.tools).knowledgeBases).toEqual({ hidden: { create: true, update: false }, leads: { create: true, update: true } });
  });

  it("an unknown context id throws, naming it", () => {
    expect(() =>
      applyAgentChanges({ id: "a1", tools: [] }, { knowledge_editor: { contexts: { secret: { create: true, update: false } } } }, refs()),
    ).toThrow(/secret/);
  });

  it("without a resolved list of visible knowledge bases every id is unknown", () => {
    expect(() =>
      applyAgentChanges(
        { id: "a1", tools: [] },
        { knowledge_editor: { contexts: { leads: { create: true, update: false } } } },
        { tools: { knowledge_base_editor: catalogEntry() } },
      ),
    ).toThrow(/leads/);
  });

  it("throws when the catalogue has no knowledge_base_editor", () => {
    expect(() =>
      applyAgentChanges({ id: "a1", tools: [] }, { knowledge_editor: { contexts: { leads: { create: true, update: false } } } }, { contextIds: ["leads"] }),
    ).toThrow(/not available on this instance/);
  });

  it("the same value as stored changes nothing", () => {
    const current = {
      id: "a1",
      tools: [editorEntry([
        { name: "knowledge_bases", variable: '{"leads":{"create":true,"update":true}}', type: "json" },
        { name: "skip_approval", variable: "false", type: "boolean" },
      ])],
    };
    const out = applyAgentChanges(
      current,
      { knowledge_editor: { contexts: { leads: { create: true, update: true } }, skip_approval: false } },
      refs(),
    );
    expect(out.patch).toEqual({});
    expect(out.changed).toEqual([]);
  });

  it("the same grants in another order change nothing", () => {
    const current = {
      id: "a1",
      tools: [editorEntry([
        { name: "knowledge_bases", variable: '{"faq":{"create":false,"update":true},"leads":{"create":true,"update":false}}', type: "json" },
      ])],
    };
    const out = applyAgentChanges(
      current,
      { knowledge_editor: { contexts: { leads: { create: true, update: false }, faq: { create: false, update: true } } } },
      refs(),
    );
    expect(out.changed).toEqual([]);
  });

  it("drops a stored value key from the rows it writes, so the new variable is what is read", () => {
    const current = {
      id: "a1",
      tools: [editorEntry([
        { name: "knowledge_bases", variable: "", value: "{}", type: "json" } as any,
        { name: "skip_approval", variable: "", value: "false", type: "boolean" } as any,
      ])],
    };
    const contexts = { leads: { create: true, update: false } };
    const out = applyAgentChanges(current, { knowledge_editor: { contexts, skip_approval: true } }, refs());
    const entry = findEditor(out.patch.tools);
    expect(row(entry, "knowledge_bases")).not.toHaveProperty("value");
    expect(row(entry, "skip_approval")).not.toHaveProperty("value");
    expect(parseKbEditorConfig(out.patch.tools)).toEqual({ enabled: true, knowledgeBases: contexts, skipApproval: true });
  });

  it("a visible context id named constructor is granted as asked and nothing else changes", () => {
    const current = {
      id: "a1",
      tools: [editorEntry([{ name: "knowledge_bases", variable: '{"leads":{"create":true,"update":false}}', type: "json" }])],
    };
    const out = applyAgentChanges(
      current,
      { knowledge_editor: { contexts: { leads: { create: true, update: false }, constructor: { create: false, update: true } } } },
      refs(["leads", "constructor"]),
    );
    expect(JSON.parse(row(findEditor(out.patch.tools), "knowledge_bases").variable)).toEqual({
      leads: { create: true, update: false },
      constructor: { create: false, update: true },
    });
    const unchanged = applyAgentChanges(current, { knowledge_editor: { contexts: { leads: { create: true, update: false } } } }, refs(["leads", "constructor"]));
    expect(unchanged.changed).toEqual([]);
  });

  it("keeps a stored grant on a knowledge base the user cannot see", () => {
    const current = {
      id: "a1",
      tools: [editorEntry([
        { name: "knowledge_bases", variable: '{"hidden":{"create":true,"update":false},"faq":{"create":true,"update":true}}', type: "json" },
      ])],
    };
    const out = applyAgentChanges(current, { knowledge_editor: { contexts: { leads: { create: true, update: false } } } }, refs());
    expect(JSON.parse(row(findEditor(out.patch.tools), "knowledge_bases").variable)).toEqual({
      hidden: { create: true, update: false },
      leads: { create: true, update: false },
    });
  });

  it("the written tools parse back to the requested contexts and skipApproval", () => {
    const contexts = { leads: { create: true, update: false }, faq: { create: false, update: true } };
    const out = applyAgentChanges({ id: "a1", tools: [] }, { knowledge_editor: { contexts, skip_approval: true } }, refs());
    expect(parseKbEditorConfig(out.patch.tools)).toEqual({ enabled: true, knowledgeBases: contexts, skipApproval: true });
    // As stored: the tools column goes through the mutation as a JSON string.
    expect(parseKbEditorConfig(JSON.stringify(out.patch.tools))).toEqual({ enabled: true, knowledgeBases: contexts, skipApproval: true });
  });
});

describe("grantsKnowledgeWrite", () => {
  it("is true when any context gets create or update", () => {
    expect(grantsKnowledgeWrite({ knowledge_editor: { contexts: { a: { create: false, update: false }, b: { create: true, update: false } } } })).toBe(true);
    expect(grantsKnowledgeWrite({ knowledge_editor: { contexts: { a: { create: false, update: true } } } })).toBe(true);
  });
  it("is false for a remove-only change or no knowledge_editor", () => {
    expect(grantsKnowledgeWrite({ knowledge_editor: { contexts: { a: { create: false, update: false } } } })).toBe(false);
    expect(grantsKnowledgeWrite({ knowledge_editor: { contexts: {} } })).toBe(false);
    expect(grantsKnowledgeWrite({ instructions: "x" })).toBe(false);
  });
});

describe("touchesUnattendedWrite", () => {
  it("is true when skip_approval is true", () =>
    expect(touchesUnattendedWrite({ knowledge_editor: { contexts: {}, skip_approval: true } })).toBe(true));
  it("is false when skip_approval is false or absent", () => {
    expect(touchesUnattendedWrite({ knowledge_editor: { contexts: {}, skip_approval: false } })).toBe(false);
    expect(touchesUnattendedWrite({ knowledge_editor: { contexts: {} } })).toBe(false);
    expect(touchesUnattendedWrite({ instructions: "x" })).toBe(false);
  });
});

describe("touchesAccess", () => {
  it("is false for an instructions change", () => expect(touchesAccess({ instructions: "x" })).toBe(false));
  it("is true for a guest access change", () => expect(touchesAccess({ guest_access: { enabled: true } })).toBe(true));
  it("is true for an access change", () => expect(touchesAccess({ access: { rights_mode: "public" } })).toBe(true));
});

describe("agentChangesSchema", () => {
  it("rejects guest_access.mode password", () => {
    expect(agentChangesSchema.safeParse({ guest_access: { enabled: true, mode: "password" } }).success).toBe(false);
  });
  // Asked on a live instance: "can you enable the feedback function for the test agent?" The Sidekick had no key for it.
  it("switches answer ratings on and off with feedback, and leaves the agent alone when it is already so", () => {
    expect(agentChangesSchema.safeParse({ feedback: true }).success).toBe(true);
    expect(agentChangesSchema.safeParse({ feedback: "yes" }).success).toBe(false);
    expect(applyAgentChanges({ feedback: false }, { feedback: true })).toEqual({ patch: { feedback: true }, changed: ["feedback"] });
    expect(applyAgentChanges({ feedback: true }, { feedback: false })).toEqual({ patch: { feedback: false }, changed: ["feedback"] });
    expect(applyAgentChanges({ feedback: true }, { feedback: true })).toEqual({ patch: {}, changed: [] });
  });
  it("rejects max_tool_steps 51", () => {
    expect(agentChangesSchema.safeParse({ max_tool_steps: 51 }).success).toBe(false);
  });
  it("rejects instructions over 40,000 characters and accepts exactly 40,000", () => {
    expect(agentChangesSchema.safeParse({ instructions: "x".repeat(40001) }).success).toBe(false);
    expect(agentChangesSchema.safeParse({ instructions: "x".repeat(40000) }).success).toBe(true);
  });
  it("accepts knowledge_editor", () => {
    const c: AgentChanges = { knowledge_editor: { contexts: { leads: { create: true, update: false } }, skip_approval: true } };
    const parsed = agentChangesSchema.safeParse(c);
    expect(parsed.success && parsed.data).toEqual(c);
  });
  it("rejects knowledge_editor without contexts", () => {
    expect(agentChangesSchema.safeParse({ knowledge_editor: { skip_approval: true } }).success).toBe(false);
  });
  it("accepts a full change", () => {
    const c: AgentChanges = { max_tool_steps: 50, guest_access: { enabled: true, mode: "public" }, access: { rights_mode: "users", users: [{ id: "1", rights: "write" }] } };
    expect(agentChangesSchema.safeParse(c).success).toBe(true);
  });
});

describe("tools.web_search", () => {
  const catalogEntry = (): AgentToolEntry => ({
    id: "internet_search",
    type: "web_search",
    name: "Internet Search",
    config: [
      { name: "provider", variable: "", type: "string" },
      { name: "api_key", variable: "", type: "variable" },
      { name: "automatic_web_search", variable: "", type: "boolean" },
      { name: "search_domain_filter", variable: "", type: "string" },
    ],
  });
  const refs = (over: Partial<AgentChangeRefs> = {}): AgentChangeRefs => ({
    tools: { internet_search: catalogEntry() },
    webSearchVariableExists: true,
    ...over,
  });
  const stored = (tools: unknown[]) => ({ id: "a1", name: "A", tools: JSON.stringify(tools) });
  const toolsOf = (patch: Record<string, any>) => patch.tools as any[];

  it("enabling internet_search with web_search stores provider and api_key rows", () => {
    const out = applyAgentChanges(
      stored([]),
      { tools: { enable: ["internet_search"], web_search: { provider: "brave", variable: "search_key" } } },
      refs(),
    );
    const entry = toolsOf(out.patch)[0];
    expect(entry.config).toEqual([
      { name: "provider", type: "string", variable: "brave" },
      { name: "api_key", type: "variable", variable: "search_key" },
      { name: "automatic_web_search", type: "boolean", variable: "" },
      { name: "search_domain_filter", type: "string", variable: "" },
    ]);
    expect(out.changed).toEqual(["tools"]);
  });

  it("enabling internet_search without web_search is refused", () => {
    expect(() => applyAgentChanges(stored([]), { tools: { enable: ["internet_search"] } }, refs())).toThrow(
      "Web search needs a key. Ask for it with sidekick_request_secret, or name an existing variable in tools.web_search.",
    );
  });

  it("enabling internet_search that is already on the agent needs no web_search", () => {
    const out = applyAgentChanges(stored([catalogEntry()]), { tools: { enable: ["internet_search"] } }, refs());
    expect(out.patch).toEqual({});
  });

  it("web_search on an agent that already has internet_search updates the two rows and keeps the other two", () => {
    const entry = {
      ...catalogEntry(),
      config: [
        { name: "provider", variable: "perplexity", type: "string" },
        { name: "perplexity_api_key", variable: "old_key", type: "variable" },
        { name: "automatic_web_search", variable: "true", type: "boolean" },
        { name: "search_domain_filter", variable: "example.com", type: "string" },
      ],
    };
    const out = applyAgentChanges(
      stored([entry]),
      { tools: { web_search: { provider: "tavily", variable: "new_key" } } },
      refs({ tools: undefined }),
    );
    const rows = toolsOf(out.patch)[0].config;
    expect(rows.find((r: any) => r.name === "perplexity_api_key")).toBeUndefined();
    expect(rows.find((r: any) => r.name === "api_key")).toEqual({ name: "api_key", type: "variable", variable: "new_key" });
    expect(rows.find((r: any) => r.name === "provider").variable).toBe("tavily");
    expect(rows.find((r: any) => r.name === "automatic_web_search").variable).toBe("true");
    expect(rows.find((r: any) => r.name === "search_domain_filter").variable).toBe("example.com");
  });

  it("web_search without internet_search on the agent and not in enable is refused", () => {
    expect(() =>
      applyAgentChanges(stored([]), { tools: { web_search: { variable: "k" } } }, refs()),
    ).toThrow(/internet_search/);
  });

  it("a variable that does not exist is refused", () => {
    expect(() =>
      applyAgentChanges(
        stored([]),
        { tools: { enable: ["internet_search"], web_search: { variable: "nope" } } },
        refs({ webSearchVariableExists: false }),
      ),
    ).toThrow('There is no variable named "nope".');
  });

  it("provider defaults to perplexity", () => {
    const out = applyAgentChanges(
      stored([]),
      { tools: { enable: ["internet_search"], web_search: { variable: "k" } } },
      refs(),
    );
    expect(row(toolsOf(out.patch)[0], "provider").variable).toBe("perplexity");
  });

  it("a key-only change keeps the provider the agent already has", () => {
    const entry = {
      ...catalogEntry(),
      config: [
        { name: "provider", variable: "brave", type: "string" },
        { name: "api_key", variable: "k1", type: "variable" },
        { name: "automatic_web_search", variable: "", type: "boolean" },
        { name: "search_domain_filter", variable: "", type: "string" },
      ],
    };
    const out = applyAgentChanges(stored([entry]), { tools: { web_search: { variable: "k2" } } }, refs({ tools: undefined }));
    const rows = toolsOf(out.patch)[0];
    expect(row(rows, "provider").variable).toBe("brave");
    expect(row(rows, "api_key").variable).toBe("k2");
  });

  it("an old entry with only perplexity_api_key falls back to perplexity", () => {
    const entry = { ...catalogEntry(), config: [{ name: "perplexity_api_key", variable: "old", type: "variable" }] };
    const out = applyAgentChanges(stored([entry]), { tools: { web_search: { variable: "k2" } } }, refs({ tools: undefined }));
    expect(row(toolsOf(out.patch)[0], "provider").variable).toBe("perplexity");
  });

  it("web_search never switches automatic_web_search on", () => {
    const out = applyAgentChanges(
      stored([]),
      { tools: { enable: ["internet_search"], web_search: { provider: "brave", variable: "k" } } },
      refs(),
    );
    expect(row(toolsOf(out.patch)[0], "automatic_web_search").variable).toBe("");
  });

  it("the same web_search again changes nothing", () => {
    const first = applyAgentChanges(stored([]), { tools: { enable: ["internet_search"], web_search: { provider: "brave", variable: "k" } } }, refs());
    const again = applyAgentChanges(
      stored(toolsOf(first.patch)),
      { tools: { web_search: { provider: "brave", variable: "k" } } },
      refs({ tools: undefined }),
    );
    expect(again.patch).toEqual({});
  });
});
