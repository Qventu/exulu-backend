import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ExuluConfig } from "@SRC/exulu/app/index";
import { SKILL_AUTHOR_TOOL_ID } from "@SRC/templates/tools/skill-author-config";

import { SIDEKICK_AGENT_ID } from "./access";
import { buildSidekickAgent, collectSidekickTools, SIDEKICK_NO_SKILLS_SENTENCE, SIDEKICK_PROMPT } from "./agent";
import { parseSidekickContext, sidekickContextPrompt } from "./context";
import { findCustomerName } from "./__tests__/customer-names";

const withUploads = {
  workers: { enabled: false },
  MCP: { enabled: false },
  fileUploads: { s3region: "eu", s3key: "k", s3secret: "s", s3Bucket: "b" },
} as unknown as ExuluConfig;
const withoutUploads = { workers: { enabled: false }, MCP: { enabled: false } } as unknown as ExuluConfig;

describe("buildSidekickAgent", () => {
  it("is a code agent with the fixed id, no model, the sandbox and 50 tool steps", () => {
    const agent = buildSidekickAgent(withUploads);
    expect(agent).toMatchObject({
      id: SIDEKICK_AGENT_ID,
      name: "Sidekick",
      source: "code",
      sandbox_enabled: true,
      max_tool_steps: 50,
    });
    expect(agent.model).toBeUndefined();
    expect(agent.instructions).toBe(SIDEKICK_PROMPT);
  });

  it("carries the shipped question, todo and web search tools as editor-shaped entries", () => {
    const tools = buildSidekickAgent(withoutUploads).tools ?? [];
    expect(tools.map((t) => t.id)).toEqual(["question_ask", "question_read", "todo_write", "todo_read", "internet_search"]);
    for (const entry of tools) {
      expect(entry).toEqual(expect.objectContaining({ type: expect.any(String), config: [], name: expect.any(String) }));
    }
  });

  it("uses ids and types the shipped tools really have", () => {
    // The tool modules load .txt files only the bundler understands, so their source is read instead.
    const source = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");
    const shipped = [
      "src/templates/tools/question/question-ask.ts",
      "src/templates/tools/question/question.ts",
      "src/templates/tools/todo/todo.ts",
      "src/templates/tools/perplexity.ts",
    ]
      .map(source)
      .join("\n");
    for (const entry of buildSidekickAgent(withoutUploads).tools ?? []) {
      expect(shipped).toMatch(new RegExp(`id: "${entry.id}",[\\s\\S]{0,400}?type: "${entry.type}"`));
    }
    const app = source("src/exulu/app/index.ts");
    for (const list of ["...todoTools,", "...questionTools,", "...perplexityTools,"]) expect(app).toContain(list);
  });

  it("adds skill authoring when file uploads are configured", () => {
    const ids = (buildSidekickAgent(withUploads).tools ?? []).map((t) => t.id);
    expect(ids).toContain(SKILL_AUTHOR_TOOL_ID);
  });

  it("leaves skill authoring out without file uploads and says so in the instructions", () => {
    const agent = buildSidekickAgent(withoutUploads);
    expect((agent.tools ?? []).map((t) => t.id)).not.toContain(SKILL_AUTHOR_TOOL_ID);
    expect(agent.instructions).toContain(SIDEKICK_NO_SKILLS_SENTENCE);
  });

  it("does not throw with an incomplete fileUploads block", () => {
    const partial = { ...withoutUploads, fileUploads: { s3region: "eu" } } as unknown as ExuluConfig;
    expect(() => buildSidekickAgent(partial)).not.toThrow();
    expect((buildSidekickAgent(partial).tools ?? []).map((t) => t.id)).not.toContain(SKILL_AUTHOR_TOOL_ID);
  });
});

describe("SIDEKICK_PROMPT", () => {
  it("names no customer", () => {
    expect(findCustomerName(SIDEKICK_PROMPT)).toBeNull();
    expect(findCustomerName(SIDEKICK_NO_SKILLS_SENTENCE)).toBeNull();
  });

  it("describes the tools truthfully", () => {
    expect(SIDEKICK_PROMPT).toContain("sidekick_read");
    expect(SIDEKICK_PROMPT).toMatch(/no fragments, aliases or directives/);
    expect(SIDEKICK_PROMPT).toContain("sidekick_agent_create");
    expect(SIDEKICK_PROMPT).toContain("sidekick_agent_update");
    expect(SIDEKICK_PROMPT).toContain("sidekick_changed");
    expect(SIDEKICK_PROMPT).toContain('sidekick_playbook (name "method")');
    expect(SIDEKICK_PROMPT).toContain('"reading-the-instance"');
    expect(SIDEKICK_PROMPT).toContain('"agent-settings"');
  });
});

describe("collectSidekickTools", () => {
  it("returns nothing for another agent", () => {
    expect(collectSidekickTools({ id: "another" } as any, {})).toEqual([]);
    expect(collectSidekickTools(undefined, {})).toEqual([]);
  });

  it("returns the four Sidekick tools for the Sidekick", () => {
    const tools = collectSidekickTools(buildSidekickAgent(withoutUploads), { approvedTools: [], context: { route: "/agents" } });
    expect(tools.map((t) => t.id).sort()).toEqual(
      ["sidekick_agent_create", "sidekick_agent_update", "sidekick_playbook", "sidekick_read"].sort(),
    );
  });
});

describe("parseSidekickContext", () => {
  it("accepts a route alone", () => {
    expect(parseSidekickContext({ route: "/agents" })).toEqual({ route: "/agents" });
  });

  it("rejects a missing route and non-objects", () => {
    expect(parseSidekickContext({})).toBeUndefined();
    expect(parseSidekickContext("x")).toBeUndefined();
    expect(parseSidekickContext(undefined)).toBeUndefined();
  });

  it("strips unknown keys", () => {
    expect(parseSidekickContext({ route: "/agents", admin: true, entity: { type: "agent", id: "a1", extra: 1 } })).toEqual({
      route: "/agents",
      entity: { type: "agent", id: "a1" },
    });
  });

  it("rejects an unknown entity type", () => {
    expect(parseSidekickContext({ route: "/agents", entity: { type: "user", id: "1" } })).toBeUndefined();
  });
});

describe("sidekickContextPrompt", () => {
  it("is empty without a context", () => {
    expect(sidekickContextPrompt(undefined)).toBe("");
  });

  it("states the screen, the entity, unsaved edits and the language", () => {
    const text = sidekickContextPrompt({
      route: "/agents/edit/a1",
      entity: { type: "agent", id: "a1", label: "Support" },
      dirty: [{ type: "agent", id: "a1" }],
      language: "de",
    });
    expect(text).toContain('"/agents/edit/a1"');
    expect(text).toContain('agent "Support" (id "a1")');
    expect(text).toContain('unsaved edits open for: agent "a1"');
    expect(text).toContain('language: "de"');
  });
});
