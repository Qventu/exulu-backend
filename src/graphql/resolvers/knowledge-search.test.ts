import { instantiateManagedContext } from "@SRC/exulu/managed-contexts";
import type { Knex } from "knex";
import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import type { ExuluContext } from "@SRC/exulu/context";
import { knowledgeAgentsResolver } from "./knowledge-search";

const bases = ["guide", "files", "memory"].map((id) => ({
  id,
  embedder: { model: "embed" },
})) as ExuluContext[];
const agent = {
  id: "agent",
  name: "Guide",
  active: true,
  model: "local",
  memory: "memory",
  tools: [
    { id: "other_tool" },
    {
      id: "agentic_context_search",
      config: [
        { name: "knowledge_bases", variable: JSON.stringify({ files: { enabled: false } }) },
      ],
    },
  ],
};
const agents = knowledgeAgentsResolver(bases, [
  { name: { plural: "agents" } } as ExuluTableDefinition,
]);
function request(...records: unknown[]) {
  const rows = Object.assign(records, {
    select: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
  });
  const db = jest.fn(() => rows);
  return { db: db as unknown as Knex, user: { super_admin: true } as User };
}

describe("Connected knowledge agents", () => {
  it.each([
    { role: { knowledge: "read" } },
    { role: { agents: "write" } },
    { role: { agents: "write", knowledge: "write", name: "external" } },
    { role: { agents: "write", knowledge: "write" }, scope_mode: "agents" },
  ])("requires both direct read permissions before looking up agents (%j)", async (user) => {
    const db = jest.fn();
    const req = { user: user as unknown as User, db: db as unknown as Knex };
    expect(await agents(null, {}, req)).toEqual([]);
    expect(db).not.toHaveBeenCalled();
  });

  it("recognizes legacy JSON tools and excludes agent memory and disabled bases", async () => {
    const req = request({ ...agent, tools: JSON.stringify(agent.tools) });
    expect(await agents(null, {}, req)).toEqual([
      { id: "agent", name: "Guide", model: "local", active: true, contexts: ["guide"] },
    ]);
  });

  it("does not automatically connect a knowledge agent to someone else's memory pool", async () => {
    const pool = instantiateManagedContext({
      id: "mem_0000000000001234",
      created_by: 8,
      revision: 1,
      name: "Team",
      chunker: "sentence",
      fields: [
        { name: "information", type: "longText" },
        { name: "type", type: "enum", enumValues: ["NOTE"] },
      ],
    });
    const resolve = knowledgeAgentsResolver(
      [...bases, pool],
      [{ name: { plural: "agents" } } as ExuluTableDefinition],
    );
    expect(await resolve(null, {}, request(agent))).toMatchObject([{ contexts: ["guide"] }]);
  });

  it("ignores invalid and unrelated tools without hiding other connections", async () => {
    const req = request(
      { ...agent, tools: "malformed" },
      { ...agent, tools: [{ id: "other_tool" }] },
      {
        ...agent,
        tools: [
          { id: "agentic_context_search", config: [{ name: "knowledge_bases", type: "variable" }] },
        ],
      },
      { ...agent, active: false, model: null },
    );
    expect(await agents(null, {}, req)).toEqual([
      { id: "agent", name: "Guide", model: null, active: false, contexts: ["guide"] },
    ]);
  });
});
