/**
 * The Sidekick gates. The decisions are pure functions tested directly; the
 * places that must call them (the run and compaction routes, MCP, the
 * resolvers, the workers, the channel worker) are large closures no test
 * builds, so their wiring is asserted against the source text, the way
 * src/exulu/chat-route-wiring.test.ts does for the chat route.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { User } from "@EXULU_TYPES/models/user";

import { SIDEKICK_AGENT_ID } from "./access";
import {
  hidesSidekick,
  refuseSidekickJob,
  SIDEKICK_NO_ACCESS,
  SIDEKICK_NO_MODEL,
  sidekickRunGate,
  sidekickSessionGate,
  sidekickSessionWriteRefusal,
  withoutSidekick,
  type SidekickRunGateResult,
} from "./gates";

const repo = join(__dirname, "..", "..");
const read = (path: string): string => readFileSync(join(repo, path), "utf8");

const makeUser = (agents: "read" | "write", over: Partial<User> = {}): User =>
  ({ id: 7, email: "u@example.com", role: { id: "r1", name: "editor", agents }, ...over }) as unknown as User;

const original = process.env.EXULU_ENTERPRISE_LICENSE;
beforeEach(() => {
  process.env.EXULU_ENTERPRISE_LICENSE = "EXULU_EE_test";
});
afterEach(() => {
  if (original === undefined) delete process.env.EXULU_ENTERPRISE_LICENSE;
  else process.env.EXULU_ENTERPRISE_LICENSE = original;
});

describe("sidekickRunGate", () => {
  const gate = (over: Partial<Parameters<typeof sidekickRunGate>[0]> = {}): SidekickRunGateResult =>
    sidekickRunGate({ agentId: SIDEKICK_AGENT_ID, user: makeUser("write"), publicSurface: false, ...over });

  it("has no opinion on other agents, whoever asks", () => {
    expect(gate({ agentId: "another", user: undefined, publicSurface: true })).toEqual({ ok: true });
  });

  it("refuses a user with agents read access with the exact detail", () => {
    expect(gate({ user: makeUser("read"), overrideModelId: "m" })).toEqual({ ok: false, status: 403, detail: SIDEKICK_NO_ACCESS });
    expect(SIDEKICK_NO_ACCESS).toBe("You don't have access to the Sidekick.");
  });

  it("refuses a user whose role changed from write to read between two requests", () => {
    expect(gate({ user: makeUser("write"), overrideModelId: "m" })).toEqual({ ok: true, modelId: "m" });
    expect(gate({ user: makeUser("read"), overrideModelId: "m" })).toEqual({ ok: false, status: 403, detail: SIDEKICK_NO_ACCESS });
  });

  it("refuses guests, agents-scoped API keys and the external role", () => {
    for (const user of [undefined, makeUser("write", { scope_mode: "agents" } as Partial<User>), makeUser("write", { role: { id: "x", name: "external", agents: "write" } } as any)]) {
      expect(gate({ user, overrideModelId: "m" })).toMatchObject({ ok: false, status: 403 });
    }
  });

  it("refuses the public surface even for an eligible user", () => {
    expect(gate({ publicSurface: true, overrideModelId: "m" })).toEqual({ ok: false, status: 403, detail: SIDEKICK_NO_ACCESS });
  });

  it("asks for a model when there is neither an override nor a recommended model", () => {
    expect(gate()).toEqual({ ok: false, status: 400, detail: SIDEKICK_NO_MODEL });
    expect(SIDEKICK_NO_MODEL).toBe("Choose a model for the Sidekick.");
  });

  it("uses the recommended model without an override", () => {
    expect(gate({ recommendedModel: "rec" })).toEqual({ ok: true, modelId: "rec" });
  });

  it("prefers the user's override over the recommended model", () => {
    expect(gate({ recommendedModel: "rec", overrideModelId: "mine" })).toEqual({ ok: true, modelId: "mine" });
  });
});

/** The Sidekick id as a caller might send it: Postgres treats all three as the same uuid. */
const UPPER = SIDEKICK_AGENT_ID.toUpperCase();
const MIXED = "51DEC1c0-0000-4000-8000-000000000001";

describe("Sidekick id in upper or mixed case", () => {
  it.each([UPPER, MIXED])("the run gate applies to %s", (id) => {
    expect(sidekickRunGate({ agentId: id, user: makeUser("read"), publicSurface: false, overrideModelId: "m" })).toEqual({
      ok: false,
      status: 403,
      detail: SIDEKICK_NO_ACCESS,
    });
  });

  it.each([UPPER, MIXED])("hidesSidekick, refuseSidekickJob and withoutSidekick treat %s as the Sidekick", async (id) => {
    expect(hidesSidekick(id, makeUser("read"))).toBe(true);
    expect(() => refuseSidekickJob(id, "a routine")).toThrow(/Sidekick/);
    const load = jest.fn(async (x: string) => ({ id: x }));
    await expect(withoutSidekick(load)(id)).resolves.toBeUndefined();
    expect(load).not.toHaveBeenCalled();
  });

  it.each([UPPER, MIXED])("the session gate binds %s both ways", (id) => {
    expect(sidekickSessionGate({ agentId: id, sessionAgentId: SIDEKICK_AGENT_ID, hasSession: true })).toEqual({ ok: true });
    expect(sidekickSessionGate({ agentId: "another", sessionAgentId: id, hasSession: true })).toMatchObject({ ok: false, status: 403 });
  });

  it.each([UPPER, MIXED])("the session write refusal applies to %s", (id) => {
    expect(sidekickSessionWriteRefusal({ table: "agent_sessions", agent: id, user: makeUser("read") })).toBe(SIDEKICK_NO_ACCESS);
  });

  it("no Sidekick id comparison in the wired files uses === or !==", () => {
    for (const path of [
      "ee/sidekick/gates.ts",
      "ee/sidekick/agent.ts",
      "src/mcp/index.ts",
      "src/exulu/agent-as-tool.ts",
      "src/exulu/routes.ts",
      "src/graphql/schemas/index.ts",
    ]) {
      expect([path, /[!=]==\s*SIDEKICK_AGENT_ID|SIDEKICK_AGENT_ID\s*[!=]==/.test(read(path))]).toEqual([path, false]);
    }
  });
});

describe("hidesSidekick", () => {
  it("hides the Sidekick from an ineligible user only", () => {
    expect(hidesSidekick(SIDEKICK_AGENT_ID, makeUser("read"))).toBe(true);
    expect(hidesSidekick(SIDEKICK_AGENT_ID, undefined)).toBe(true);
    expect(hidesSidekick(SIDEKICK_AGENT_ID, makeUser("write"))).toBe(false);
    expect(hidesSidekick("another", makeUser("read"))).toBe(false);
  });
});

describe("refuseSidekickJob and withoutSidekick", () => {
  it("throws for the Sidekick only", () => {
    expect(() => refuseSidekickJob(SIDEKICK_AGENT_ID, "a routine")).toThrow(/Sidekick/);
    expect(() => refuseSidekickJob("another", "a routine")).not.toThrow();
  });

  it("never loads the Sidekick and passes other ids through", async () => {
    const load = jest.fn(async (id: string) => ({ id }));
    const guarded = withoutSidekick(load);
    await expect(guarded(SIDEKICK_AGENT_ID)).resolves.toBeUndefined();
    await expect(guarded("another")).resolves.toEqual({ id: "another" });
    expect(load).toHaveBeenCalledTimes(1);
  });
});

/**
 * Index of a refusal block `if (!<name>.ok) { res.status(<name>.status).json({ detail: <name>.detail }); return; }`
 * in `source`, or -1. Only a complete block counts.
 */
const refusalAt = (source: string, name: string): number => {
  const block = new RegExp(
    `if \\(!${name}\\.ok\\) \\{\\s*res\\.status\\(${name}\\.status\\)\\.json\\(\\{ detail: ${name}\\.detail \\}\\);\\s*return;\\s*\\}`,
  );
  return source.search(block);
};

describe("sidekickSessionGate", () => {
  const other = "11111111-1111-4111-8111-111111111111";

  it("has nothing to bind without a session", () => {
    expect(sidekickSessionGate({ agentId: SIDEKICK_AGENT_ID, hasSession: false })).toEqual({ ok: true });
  });

  it("lets the Sidekick continue a Sidekick session", () => {
    expect(sidekickSessionGate({ agentId: SIDEKICK_AGENT_ID, sessionAgentId: SIDEKICK_AGENT_ID, hasSession: true })).toEqual({ ok: true });
  });

  it("lets another agent continue its own session", () => {
    expect(sidekickSessionGate({ agentId: other, sessionAgentId: other, hasSession: true })).toEqual({ ok: true });
  });

  it("refuses the Sidekick on another agent's session, e.g. a routine-run session", () => {
    expect(sidekickSessionGate({ agentId: SIDEKICK_AGENT_ID, sessionAgentId: other, hasSession: true })).toEqual({
      ok: false,
      status: 403,
      detail: SIDEKICK_NO_ACCESS,
    });
  });

  it("refuses the Sidekick on a session with no agent", () => {
    expect(sidekickSessionGate({ agentId: SIDEKICK_AGENT_ID, sessionAgentId: null, hasSession: true })).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses another agent on a Sidekick session", () => {
    expect(sidekickSessionGate({ agentId: other, sessionAgentId: SIDEKICK_AGENT_ID, hasSession: true })).toEqual({
      ok: false,
      status: 403,
      detail: SIDEKICK_NO_ACCESS,
    });
  });
});

describe("wiring: agent run route", () => {
  const routes = read("src/exulu/routes.ts");
  // Each route's own region, so an index in one can never satisfy the other.
  const runRoute = routes.split("const registerAgentRunRoute = (slug: string) => {")[1]!.split("const registerAgentCompactRoute")[0]!;
  const compactRoute = routes.split("const registerAgentCompactRoute = (slug: string) => {")[1]!.split("registerAgentRunRoute(")[0]!;

  it("has exactly one run gate and one session gate per route", () => {
    for (const route of [runRoute, compactRoute]) {
      expect(route.split("sidekickRunGate({").length - 1).toBe(1);
      expect(route.split("sidekickSessionGate({").length - 1).toBe(1);
    }
  });

  it("runs the gate right after authentication, before the guest gate and any generation", () => {
    const auth = runRoute.indexOf("const user = authenticationResult.user;");
    const gate = runRoute.indexOf("const sidekickGate = sidekickRunGate({");
    expect(auth).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(auth);
    expect(gate).toBeLessThan(runRoute.indexOf("evaluateGuestChatAccess("));
    expect(gate).toBeLessThan(runRoute.indexOf("generateStream({"));
    expect(gate).toBeLessThan(runRoute.indexOf("generateSync({"));
    const call = runRoute.slice(gate).split("});")[0]!;
    expect(call).toContain("agentId: agent.id");
    expect(call).toMatch(/\buser,/);
    expect(call).toContain("publicSurface: isPublicSurface(req)");
    expect(call).toContain("recommendedModel: isSidekickAgentId(agent.id)");
    expect(call).toContain("(await resolveSidekickSettings(config)).recommendedModel ?? undefined");
  });

  it("returns the gate's refusal right after the gate, before the guest gate and any generation", () => {
    const gate = runRoute.indexOf("const sidekickGate = sidekickRunGate({");
    const refusal = refusalAt(runRoute, "sidekickGate");
    expect(refusal).toBeGreaterThan(gate);
    expect(refusal).toBeLessThan(runRoute.indexOf("evaluateGuestChatAccess("));
    expect(refusal).toBeLessThan(runRoute.indexOf("generateStream({"));
    expect(refusal).toBeLessThan(runRoute.indexOf("generateSync({"));
  });

  it("binds the session to the agent after the session access check, before any generation", () => {
    const access = runRoute.indexOf('checkRecordAccess(session, "write", user)');
    const gate = runRoute.indexOf("const sidekickSession = sidekickSessionGate({ agentId: agent.id, sessionAgentId: session?.agent, hasSession: true });");
    const refusal = refusalAt(runRoute, "sidekickSession");
    expect(access).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(access);
    expect(refusal).toBeGreaterThan(gate);
    expect(refusal).toBeLessThan(runRoute.indexOf("generateStream({"));
    expect(refusal).toBeLessThan(runRoute.indexOf("generateSync({"));
  });

  it("takes the model from the gate when it chose one", () => {
    expect(runRoute).toContain("const modelId = sidekickGate.modelId ?? overrideModelId ?? agent.model;");
  });

  it("reads sidekickContext only for the Sidekick and hands it to generation", () => {
    expect(runRoute).toContain(
      "isSidekickAgentId(agent.id) ? parseSidekickContext(req.body?.sidekickContext) : undefined",
    );
    expect(runRoute).toContain("sidekickContextPrompt(sidekickContext)");
    expect(runRoute.split("generateStream({")[1]!.split("});")[0]).toContain("sidekickContext,");
    expect(runRoute.split("generateSync({")[1]!.split("});")[0]).toContain("sidekickContext,");
  });

  it("records no adoption for the Sidekick", () => {
    expect(runRoute).toContain("if (adoptionSession && !isSidekickAgentId(agent.id)) {");
  });

  it("gates the compaction route before it summarises", () => {
    const gate = compactRoute.indexOf("const sidekickGate = sidekickRunGate({");
    const refusal = refusalAt(compactRoute, "sidekickGate");
    const summarise = compactRoute.indexOf("compactSession({");
    expect(gate).toBeGreaterThan(compactRoute.indexOf("const user = authenticationResult.user;"));
    expect(refusal).toBeGreaterThan(gate);
    expect(refusal).toBeLessThan(summarise);
    const call = compactRoute.slice(gate).split("});")[0]!;
    expect(call).toContain("agentId: agent.id");
    expect(call).toMatch(/\buser,/);
    expect(call).toContain("recommendedModel: isSidekickAgentId(agent.id)");
    expect(compactRoute).toContain("const modelId = sidekickGate.modelId ?? overrideModelId ?? agent.model;");
  });

  it("binds the compaction session to the agent before it summarises", () => {
    const access = compactRoute.indexOf('checkRecordAccess(sessionRow, "write", user)');
    const gate = compactRoute.indexOf("const sidekickSession = sidekickSessionGate({ agentId: agent.id, sessionAgentId: sessionRow.agent, hasSession: true });");
    const refusal = refusalAt(compactRoute, "sidekickSession");
    expect(gate).toBeGreaterThan(access);
    expect(refusal).toBeGreaterThan(gate);
    expect(refusal).toBeLessThan(compactRoute.indexOf("compactSession({"));
  });

  it("puts the sidekick block in the config payload", () => {
    const payload = routes.split('app.get("/config"')[1]!.split("const registerAgentRunRoute")[0]!;
    expect(payload).toMatch(
      /sidekick: \{\s*enabled: isSidekickLicensed\(\),\s*recommendedModel: isSidekickLicensed\(\) \? \(await resolveSidekickSettings\(config\)\)\.recommendedModel : null,\s*agentId: SIDEKICK_AGENT_ID,\s*\}/,
    );
  });
});

describe("wiring: other entry points", () => {
  it("MCP answers 404 for the Sidekick before loading or configuring it", () => {
    const mcp = read("src/mcp/index.ts");
    const route = mcp.split('express.post("/mcp/:agent"')[1]!;
    const refusal = route.indexOf("isSidekickAgentId(req.params.agent)");
    expect(refusal).toBeGreaterThan(0);
    expect(refusal).toBeLessThan(route.indexOf("exuluApp.get().agent(req.params.agent)"));
    expect(route.slice(refusal, refusal + 200)).toContain("res.status(404)");
  });

  it("agentById and agentByIds hide the Sidekick from ineligible users", () => {
    const resolvers = read("src/graphql/resolvers/index.ts");
    const byId = resolvers.split("[`${tableNameSingular}ById`]")[1]!.split("[`${tableNameSingular}ByIds`]")[0]!;
    const byIds = resolvers.split("[`${tableNameSingular}ByIds`]")[1]!.split("[`${tableNameSingular}One`]")[0]!;
    // The hide comes before the access check and the field projection, and passes the user.
    const byIdHide = byId.indexOf("hidesSidekick(result.id, context.user)");
    expect(byIdHide).toBeGreaterThan(byId.indexOf("result = await exuluApp.get().agent(args.id);"));
    expect(byIdHide).toBeLessThan(byId.indexOf('checkRecordAccess(result, "read", context.user)'));
    expect(byIdHide).toBeLessThan(byId.indexOf("requestedFields.forEach"));
    expect(byId.slice(byIdHide).split("}")[0]).toContain("result = undefined;");
    const byIdsHide = byIds.indexOf("if (agent && !hidesSidekick(agent.id, context.user)) {");
    expect(byIdsHide).toBeGreaterThan(byIds.indexOf("agent = await exuluApp.get().agent(id);"));
    expect(byIdsHide).toBeLessThan(byIds.indexOf('checkRecordAccess(agent, "read", context.user)'));
    expect(byIdsHide).toBeLessThan(byIds.indexOf("requestedFields.forEach"));
  });

  it("the tools resolver never offers the Sidekick as an agent tool", () => {
    const schemas = read("src/graphql/schemas/index.ts");
    const resolver = schemas.split('resolvers.Query["tools"]')[1]!.split("createAgentTool(")[0]!;
    expect(resolver).toContain("!isSidekickAgentId(agent.id)");
  });

  it("createAgentTool returns nothing for the Sidekick", () => {
    expect(read("src/exulu/agent-as-tool.ts")).toContain("if (!agent || isSidekickAgentId(agent.id)) {");
  });

  it("routine and eval jobs refuse the Sidekick", () => {
    const workers = read("ee/workers.ts");
    const workflow = workers.split("const validateWorkflowPayload")[1]!.split("const validateEvalPayload")[0]!;
    const evalPayload = workers.split("const validateEvalPayload")[1]!.split("\n};")[0]!;
    expect(workflow).toContain('refuseSidekickJob(workflow.agent, "a routine")');
    expect(evalPayload).toContain('refuseSidekickJob(evalRun.agent_id, "an eval run")');
  });

  it("the channel worker never loads the Sidekick", () => {
    const worker = read("src/exulu/channels/worker.ts");
    expect(worker).toContain("const loadAgent = withoutSidekick((id: string) => exuluApp.get().agent(id));");
  });

  it("convert collects the Sidekick tools beside the skill author tools, honouring disabled", () => {
    const convert = read("src/templates/tools/convert-exulu-tools-to-ai-sdk-tools.ts");
    expect(convert).toMatch(
      /for \(const sidekickTool of collectSidekickTools\(agent, \{ approvedTools, context: sidekickContext, user, config: exuluConfig \}\)\) \{\s*if \(!disabled\.has\(sidekickTool\.id\)\) \{/,
    );
  });

  it("ExuluApp registers the Sidekick only when licensed", () => {
    const app = read("src/exulu/app/index.ts");
    expect(app).toMatch(/if \(isSidekickLicensed\(\)\) \{\s*this\._agents\.push\(buildSidekickAgent\(config\)\);/);
  });
});

describe("sidekickSessionWriteRefusal", () => {
  it("refuses an ineligible user a session naming the Sidekick", () => {
    expect(sidekickSessionWriteRefusal({ table: "agent_sessions", agent: SIDEKICK_AGENT_ID, user: makeUser("read") })).toBe(SIDEKICK_NO_ACCESS);
    expect(sidekickSessionWriteRefusal({ table: "agent_sessions", agent: SIDEKICK_AGENT_ID, user: undefined })).toBe(SIDEKICK_NO_ACCESS);
  });

  it("lets an eligible user create a Sidekick session", () => {
    expect(sidekickSessionWriteRefusal({ table: "agent_sessions", agent: SIDEKICK_AGENT_ID, user: makeUser("write") })).toBeNull();
  });

  it("has no opinion on other agents, on writes without an agent, or on other tables", () => {
    expect(sidekickSessionWriteRefusal({ table: "agent_sessions", agent: "another", user: makeUser("read") })).toBeNull();
    expect(sidekickSessionWriteRefusal({ table: "agent_sessions", agent: undefined, user: makeUser("read") })).toBeNull();
    expect(sidekickSessionWriteRefusal({ table: "agents", agent: SIDEKICK_AGENT_ID, user: makeUser("read") })).toBeNull();
  });
});

describe("wiring: agent_sessions writes", () => {
  const mutations = read("src/graphql/mutations/index.ts");
  const region = (name: string, next: string): string =>
    mutations.split("[`${tableNamePlural}" + name + "`]")[1]!.split("[`${tableNamePlural}" + next + "`]")[0]!;
  const refusal = (agentExpr: string) =>
    `const sidekickRefusal = sidekickSessionWriteRefusal({ table: tableNamePlural, agent: ${agentExpr}, user: context.user });\n      if (sidekickRefusal) throw new Error(sidekickRefusal);`;

  it.each([
    ["CreateOne", "UpdateOne", "input?.agent", ".insert("],
    ["UpdateOne", "UpdateOneById", "input?.agent", ".update("],
    ["UpdateOneById", "RemoveOneById", "input?.agent", ".update("],
    ["CopyOneById", "CreateOne", "item.agent", ".insert("],
  ])("%s refuses before it writes", (name, next, agentExpr, write) => {
    const source = region(name, next);
    const check = source.indexOf(refusal(agentExpr));
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(source.indexOf(write));
    if (name === "CopyOneById") expect(check).toBeGreaterThan(source.indexOf("const item = await db.from(tableNamePlural)"));
  });
});
