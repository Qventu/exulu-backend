import { parse, validate } from "graphql";

import { createSDL } from "@SRC/graphql/schemas/index";
import { evalRunsSchema, evalSetsSchema, feedbackSchema, rolesSchema, testCasesSchema, workflowTemplatesSchema } from "@EE/schemas";
import { addCoreFields, coreSchemas } from "@SRC/postgres/core-schema";

import { findCustomerName } from "@SRC/__tests__/sidekick/customer-names";
import { createSidekickPlaybookTool, type SidekickPlaybookOutput } from "./playbook-tool";
import { PLAYBOOKS } from "./playbooks";
import { READ_QUERIES } from "./playbooks/reading-the-instance";
import { assertQueryOnly } from "./read-tool";

const exec = (params: Record<string, unknown>) =>
  (createSidekickPlaybookTool() as any).tool.execute({ user: { id: 1 }, ...params }, {}) as Promise<SidekickPlaybookOutput>;

const NAMES = ["method", "reading-the-instance", "agent-settings", "testing-and-scheduling"];

describe("sidekick_playbook", () => {
  it("needs no approval", () => {
    expect(createSidekickPlaybookTool().needsApproval).toBe(false);
  });

  it("lists the four playbooks with their summaries when no name is given", async () => {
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

  /** The text of one "### n. Heading" point of the method, up to the next heading. */
  const methodPoint = (n: number) => {
    const body = PLAYBOOKS.method.body;
    const start = body.indexOf(`### ${n}. `);
    const end = body.indexOf("\n#", start + 1);
    return body.slice(start, end);
  };

  it("method: routines and evals are built with the tools, no longer by hand", () => {
    for (const n of [11, 13]) {
      expect(methodPoint(n)).not.toContain("by hand");
      expect(methodPoint(n)).toContain("testing-and-scheduling");
    }
    const after = PLAYBOOKS.method.body.slice(PLAYBOOKS.method.body.indexOf("## After building"));
    expect(after).toContain("testing-and-scheduling");
    expect(after).not.toMatch(/by hand[^.]*(routine|eval|test)/i);
  });

  it("method point 6: a person without the right gets no card, and stored keys serve tool settings and request actions", () => {
    const point = methodPoint(6);
    expect(point).not.toContain("the card is refused");
    expect(point).toMatch(/get no card/);
    expect(point).toMatch(/cannot store keys/);
    expect(point).not.toContain("made available to that one skill or action");
    expect(point).toMatch(/tool settings such as web search/);
    expect(point).toMatch(/request actions of a skill/);
    expect(point).not.toMatch(/come later/);
  });

  /** The "Out of reach" section of agent-settings. */
  const outOfReach = () => {
    const body = PLAYBOOKS["agent-settings"].body;
    return body.slice(body.indexOf("## Out of reach"));
  };

  it("agent-settings keeps the secure key card out of the out-of-reach list but still says never in the chat", () => {
    expect(outOfReach()).not.toContain("sidekick_request_secret");
    const body = PLAYBOOKS["agent-settings"].body;
    const keys = body.slice(body.indexOf("## Keys and variables"), body.indexOf("## Out of reach"));
    expect(keys).toContain("sidekick_request_secret");
    expect(keys).toContain("Never ask for a key in the chat");
  });

  it("agent-settings names what is out of reach, and routines and evals are no longer among it", () => {
    const section = outOfReach();
    for (const thing of ["knowledge bases", "Variables", "Artifacts", "avatar", "guest password"]) {
      expect(section).toContain(thing);
    }
    expect(section).not.toMatch(/Routines|Evals|\/workflows|\/evals/);
  });

  it("method has a Research section covering search, reading, sources, untrusted text and the no-search case", () => {
    const body = PLAYBOOKS.method.body;
    const start = body.indexOf("## Research");
    expect(start).toBeGreaterThan(-1);
    const section = body.slice(start, body.indexOf("\n## ", start + 4));
    for (const thing of ["internet_search", "read_web_page", "documentation", "address", "information only", "ask the person for the address"]) {
      expect([thing, section.includes(thing)]).toEqual([thing, true]);
    }
    // The old statement that secrets cannot be stored is no longer true.
    expect(body).not.toContain("you cannot store secrets");
    expect(body).toContain("sidekick_request_secret");
  });

  it("agent-settings explains tools.web_search and the secure key card, and no longer tells the user to avoid it", () => {
    const body = PLAYBOOKS["agent-settings"].body;
    expect(body).toContain("tools.web_search");
    expect(body).toContain("sidekick_request_secret");
    expect(body).toMatch(/shared costs/);
    expect(body).toMatch(/automatic (web )?search/i);
    expect(body).not.toMatch(/Never ask for a key in the chat\.\n- Artifacts/);
  });

  it("agent-settings documents the knowledge base editor and how an artifact is linked", () => {
    const body = PLAYBOOKS["agent-settings"].body;
    expect(body).toContain("knowledge_editor");
    expect(body).toContain("skip_approval");
    expect(body).toContain(
      "An artifact is linked to an agent on the artifact itself, on the **Artifacts** screen (/artifacts); an agent has no artifact section. Never tell the user otherwise.",
    );
    // The sentence about tools added with empty settings excludes the knowledge base editor.
    expect(body).toMatch(/added with empty settings[^.]*except the knowledge base editor/);
  });

  it("testing-and-scheduling covers cost, tools without asking, the pass mark and the rest", () => {
    const body = PLAYBOOKS["testing-and-scheduling"].body;
    for (const thing of [
      "cost",
      "without asking",
      "pass mark",
      "not started",
      "placeholder",
      "timezone",
      "auto-approve",
      "Triggers section",
      "evalRunId",
      "does not see the question",
      "Never claim",
    ]) {
      expect([thing, body.includes(thing)]).toEqual([thing, true]);
    }
  });

  it("testing-and-scheduling: a re-run replaces the earlier results, so quote them first or start a new run", () => {
    const body = PLAYBOOKS["testing-and-scheduling"].body;
    expect(body).toMatch(/it replaces that run's earlier results/);
    expect(body).toMatch(/quote the previous scores to the user/);
    expect(body).toMatch(/start a NEW run with the same pass mark/);
    expect(body).not.toMatch(/so the results compare like for like/);
  });

  it("method: improving an agent from feedback counts first, checks access before reading a conversation, and changes nothing unasked", () => {
    const body = PLAYBOOKS.method.body;
    expect(body).toMatch(/## Improving an agent from feedback/);
    expect(body).toMatch(/Count first/);
    expect(body).toMatch(/check whether the user may read the conversation, and only then read its messages/);
    expect(body).toMatch(/Never read messages of a conversation the check did not answer for/);
    expect(body).toMatch(/nothing is changed before the user confirms/);
    expect(body).toMatch(/never names or contact details of the people who wrote them/);
    expect(PLAYBOOKS.method.summary).toMatch(/feedback/);
  });

  it("reading-the-instance: the conversation behind a feedback entry is read only after the access check", () => {
    const titles = READ_QUERIES.map((q) => q.title);
    const check = titles.indexOf("The conversation a feedback entry was given in (may this person read it?)");
    const messages = titles.indexOf("Messages of that conversation");
    expect(check).toBeGreaterThan(-1);
    expect(messages).toBe(check + 1);
    expect(READ_QUERIES[messages]!.when).toMatch(/^Only after the query above answered for this session/);
    expect(READ_QUERIES[messages]!.query).toMatch(/filters: \[\{ session: \{ eq: \$session \} \}\]/);
    expect(PLAYBOOKS["reading-the-instance"].summary).toMatch(/feedback/);
  });

  it("agent-settings: names the feedback switch in the editor's words, and the agent query reads it", () => {
    expect(PLAYBOOKS["agent-settings"].body).toMatch(/`feedback` \("Feedback collection"\): shows a thumbs up and a thumbs down/);
    expect(READ_QUERIES.find((q) => q.title === "One agent in full")!.query).toMatch(/\bfeedback\b/);
  });

  it("testing-and-scheduling: on a first switch-on, leaving the senders out means anyone may send", () => {
    const body = PLAYBOOKS["testing-and-scheduling"].body;
    expect(body).toMatch(/On a routine with no trigger yet, leaving it out means anyone who knows the address may send/);
    expect(body).toMatch(/on the first switch-on always pass a list, unless the user chose to leave it open/);
  });

  it("testing-and-scheduling: before changing a routine that runs on its own, say what is live", () => {
    const body = PLAYBOOKS["testing-and-scheduling"].body;
    expect(body).toMatch(/Before you change the agent, the steps or automatic approval of an existing routine, read the routine with its schedule and its triggers/);
    expect(body).toMatch(/queue of a routine with a schedule cannot be changed/);
  });

  it("testing-and-scheduling: schedule cost, roles and access, workers, and the Sidekick refusal", () => {
    const body = PLAYBOOKS["testing-and-scheduling"].body;
    expect(body).toMatch(/say how often it will run[^.]*each run costs the model calls of a full agent run/);
    expect(body).toMatch(/Running once also needs the user to have a role/);
    expect(body).toMatch(/Reading a schedule needs write access to the routine/);
    expect(body).toMatch(/busy with other runs \(the test queue handles one run at a time\)/);
    expect(body).toMatch(/Suggest the user waits/);
    expect(body).toMatch(/every tool that names an agent refuses you/);
    expect(body).not.toMatch(/plainly implausible/);
  });

  it("reading-the-instance: the routine and its schedule and triggers are separate queries, the latter saying it needs write access", () => {
    const routine = READ_QUERIES.find((q) => q.title === "One routine")!;
    const live = READ_QUERIES.find((q) => q.title === "Schedule and triggers of one routine")!;
    expect(routine.query).toContain("workflow_templateById");
    expect(routine.query).not.toMatch(/workflowSchedule|workflowTriggers/);
    expect(live.query).toContain("workflowSchedule(");
    expect(live.query).toContain("workflowTriggers(");
    expect(live.query).not.toContain("workflow_templateById");
    expect(live.when).toMatch(/needs write access/);
  });

  it("reading-the-instance covers agents, skills, tools, contexts, memory bases, roles, users and models", () => {
    const fields = READ_QUERIES.map((q) => q.query).join("\n");
    for (const root of [
      "agentsPagination",
      "skillsPagination",
      "tools(",
      "contexts",
      "memoryBases",
      "rolesPagination",
      "usersPagination",
      "litellmCatalog",
      "eval_setsPagination",
      "test_casesPagination",
      "eval_runsPagination",
      "workflow_templatesPagination",
      "workflow_templateById",
      "workflowSchedule(",
      "workflowTriggers(",
    ]) {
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

  it("no query selects a trigger's webhook address or a secret", () => {
    for (const q of READ_QUERIES) expect([q.title, /webhook_url|secret/.test(q.query)]).toEqual([q.title, false]);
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
      addCoreFields(evalSetsSchema),
      addCoreFields(testCasesSchema),
      addCoreFields(evalRunsSchema),
      addCoreFields(workflowTemplatesSchema),
      addCoreFields(feedbackSchema),
      core.agentSessionsSchema(),
      core.agentMessagesSchema(),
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
