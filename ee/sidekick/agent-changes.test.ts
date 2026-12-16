import { agentChangesSchema, applyAgentChanges, touchesAccess, type AgentChanges } from "./agent-changes";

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

describe("touchesAccess", () => {
  it("is false for an instructions change", () => expect(touchesAccess({ instructions: "x" })).toBe(false));
  it("is true for a guest access change", () => expect(touchesAccess({ guest_access: { enabled: true } })).toBe(true));
  it("is true for an access change", () => expect(touchesAccess({ access: { rights_mode: "public" } })).toBe(true));
});

describe("agentChangesSchema", () => {
  it("rejects guest_access.mode password", () => {
    expect(agentChangesSchema.safeParse({ guest_access: { enabled: true, mode: "password" } }).success).toBe(false);
  });
  it("rejects max_tool_steps 51", () => {
    expect(agentChangesSchema.safeParse({ max_tool_steps: 51 }).success).toBe(false);
  });
  it("rejects instructions over 40,000 characters and accepts exactly 40,000", () => {
    expect(agentChangesSchema.safeParse({ instructions: "x".repeat(40001) }).success).toBe(false);
    expect(agentChangesSchema.safeParse({ instructions: "x".repeat(40000) }).success).toBe(true);
  });
  it("accepts a full change", () => {
    const c: AgentChanges = { max_tool_steps: 50, guest_access: { enabled: true, mode: "public" }, access: { rights_mode: "users", users: [{ id: "1", rights: "write" }] } };
    expect(agentChangesSchema.safeParse(c).success).toBe(true);
  });
});
