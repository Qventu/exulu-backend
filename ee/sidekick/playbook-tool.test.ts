import { parse, validate } from "graphql";

import { createSDL } from "@SRC/graphql/schemas/index";
import { rolesSchema } from "@EE/schemas";
import { addCoreFields, coreSchemas } from "@SRC/postgres/core-schema";

import { findCustomerName } from "@SRC/__tests__/sidekick/customer-names";
import { createSidekickPlaybookTool, type SidekickPlaybookOutput } from "./playbook-tool";
import { PLAYBOOKS } from "./playbooks";
import { READ_QUERIES } from "./playbooks/reading-the-instance";
import { assertQueryOnly } from "./read-tool";

const exec = (params: Record<string, unknown>) =>
  (createSidekickPlaybookTool() as any).tool.execute({ user: { id: 1 }, ...params }, {}) as Promise<SidekickPlaybookOutput>;

const NAMES = ["method", "reading-the-instance", "agent-settings"];

describe("sidekick_playbook", () => {
  it("needs no approval", () => {
    expect(createSidekickPlaybookTool().needsApproval).toBe(false);
  });

  it("lists the three playbooks with their summaries when no name is given", async () => {
    const out = await exec({});
    expect(out.type).toBe("sidekick_playbook_list");
    if (out.type !== "sidekick_playbook_list") return;
    expect(out.playbooks.map((p) => p.name)).toEqual(NAMES);
    for (const p of out.playbooks) {
      expect(p.summary.length).toBeGreaterThan(20);
      expect(out.result).toContain(`${p.name}: ${p.summary}`);
    }
  });

  it("returns the body of a named playbook", async () => {
    const out = await exec({ name: "method" });
    expect(out).toEqual({ type: "sidekick_playbook", name: "method", title: PLAYBOOKS.method.title, result: PLAYBOOKS.method.body });
  });

  it("refuses an unknown name and lists the valid ones", async () => {
    const out = await exec({ name: "secrets" });
    expect(out.type).toBe("sidekick_error");
    for (const name of NAMES) expect(out.result).toContain(name);
  });
});

describe("playbook content", () => {
  it.each(NAMES)("%s names no customer", (name) => {
    const p = PLAYBOOKS[name as keyof typeof PLAYBOOKS];
    expect(findCustomerName(p.title)).toBeNull();
    expect(findCustomerName(p.summary)).toBeNull();
    expect(findCustomerName(p.body)).toBeNull();
  });

  it("method carries the thirteen points as headings, in order", () => {
    const headings = [
      "Knowledge",
      "The job",
      "Shared state",
      "Interface",
      "Tools",
      "Secrets and variables",
      "Behaviour",
      "Language",
      "Memory",
      "Access",
      "Background work",
      "Model",
      "Evals",
    ];
    const body = PLAYBOOKS.method.body;
    const positions = headings.map((h, i) => body.indexOf(`### ${i + 1}. ${h}\n`));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("method states the two rules", () => {
    const body = PLAYBOOKS.method.body;
    expect(body).toContain("build nothing before the user approves");
    expect(body).toContain("say so and name the screen");
  });

  it("agent-settings names what is out of reach", () => {
    const body = PLAYBOOKS["agent-settings"].body;
    for (const thing of ["knowledge bases", "Variables", "Routines", "Evals", "Artifacts", "avatar", "guest password"]) {
      expect(body).toContain(thing);
    }
  });

  it("reading-the-instance covers agents, skills, tools, contexts, memory bases, roles, users and models", () => {
    const fields = READ_QUERIES.map((q) => q.query).join("\n");
    for (const root of ["agentsPagination", "skillsPagination", "tools(", "contexts", "memoryBases", "rolesPagination", "usersPagination", "litellmCatalog"]) {
      expect(fields).toContain(root);
    }
    for (const q of READ_QUERIES) expect(PLAYBOOKS["reading-the-instance"].body).toContain(q.query);
  });
});

describe("reading-the-instance queries", () => {
  // The tools resolver pages from 0 (start = page * limit in
  // src/graphql/schemas/index.ts); the generated *Pagination resolvers page
  // from 1 (offset (page - 1) * limit in src/graphql/resolvers/index.ts).
  it("the tools example asks for the first page, page 0", () => {
    const tools = READ_QUERIES.find((q) => q.query.includes("tools("));
    expect(tools?.variables?.page).toBe(0);
    expect(PLAYBOOKS["reading-the-instance"].body).toMatch(/`tools` list counts pages from 0/);
  });

  it("every *Pagination example starts at page 1", () => {
    const paginated = READ_QUERIES.filter((q) => /Pagination\(/.test(q.query));
    expect(paginated.length).toBeGreaterThan(4);
    for (const q of paginated) {
      const page = q.variables?.page ?? Number(q.query.match(/Pagination\(page: (\d+)/)?.[1]);
      expect([q.title, page]).toEqual([q.title, 1]);
    }
  });

  it.each(READ_QUERIES.map((q) => [q.title, q.query]))("%s passes the read tool's query check", (_title, query) => {
    expect(assertQueryOnly(query)).toEqual({ ok: true });
  });

  /*
   * The tables routes.ts builds the schema from that these queries touch
   * (roles taken directly, as coreSchemas only lists it with a licence), plus a stand-in knowledge base with id "products" for
   * the items query.
   */
  const core = coreSchemas.get();
  const products = { id: "products", fields: [], processor: undefined } as any;
  const quiet = jest.spyOn(console, "log").mockImplementation(() => {});
  const schema = createSDL(
    [
      core.usersSchema(),
      core.skillsSchema(),
      addCoreFields(rolesSchema),
      core.agentsSchema(),
      core.variablesSchema(),
      core.transcriptionJobsSchema(),
    ],
    [products],
    [],
    {} as any,
    [],
  );
  quiet.mockRestore();

  it("the schema check catches a field that does not exist", () => {
    expect(validate(schema, parse("{ agentsPagination { items { id no_such_field } } }")).length).toBeGreaterThan(0);
  });

  it.each(READ_QUERIES.map((q) => [q.title, q.query]))("%s is valid against the generated schema", (_title, query) => {
    expect(validate(schema, parse(query)).map((e) => e.message)).toEqual([]);
  });
});
