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

describe("wiring: agent run route", () => {
  const routes = read("src/exulu/routes.ts");
  const runRoute = routes.split("const registerAgentRunRoute = (slug: string) => {")[1]!.split("const registerAgentCompactRoute")[0]!;
  const compactRoute = routes.split("const registerAgentCompactRoute = (slug: string) => {")[1]!.split("registerAgentRunRoute(")[0]!;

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
    expect(call).toContain("publicSurface: isPublicSurface(req)");
    expect(call).toContain("recommendedModel: config?.sidekick?.recommendedModel");
    expect(runRoute).toMatch(/if \(!sidekickGate\.ok\) \{\s*res\.status\(sidekickGate\.status\)\.json\(\{ detail: sidekickGate\.detail \}\);\s*return;/);
  });

  it("takes the model from the gate when it chose one", () => {
    expect(runRoute).toContain("const modelId = sidekickGate.modelId ?? overrideModelId ?? agent.model;");
  });

  it("reads sidekickContext only for the Sidekick and hands it to generation", () => {
    expect(runRoute).toContain(
      "agent.id === SIDEKICK_AGENT_ID ? parseSidekickContext(req.body?.sidekickContext) : undefined",
    );
    expect(runRoute).toContain("sidekickContextPrompt(sidekickContext)");
    expect(runRoute.split("generateStream({")[1]!.split("});")[0]).toContain("sidekickContext,");
    expect(runRoute.split("generateSync({")[1]!.split("});")[0]).toContain("sidekickContext,");
  });

  it("records no adoption for the Sidekick", () => {
    expect(runRoute).toContain("if (adoptionSession && agent.id !== SIDEKICK_AGENT_ID) {");
  });

  it("gates the compaction route before it summarises", () => {
    const gate = compactRoute.indexOf("sidekickRunGate({");
    expect(gate).toBeGreaterThan(compactRoute.indexOf("const user = authenticationResult.user;"));
    expect(gate).toBeLessThan(compactRoute.indexOf("compactSession({"));
    expect(compactRoute).toContain("const modelId = sidekickGate.modelId ?? overrideModelId ?? agent.model;");
  });

  it("puts the sidekick block in the config payload", () => {
    const payload = routes.split('app.get("/config"')[1]!.split("const registerAgentRunRoute")[0]!;
    expect(payload).toMatch(
      /sidekick: \{\s*enabled: isSidekickLicensed\(\),\s*recommendedModel: config\?\.sidekick\?\.recommendedModel \?\? null,\s*agentId: SIDEKICK_AGENT_ID,\s*\}/,
    );
  });
});

describe("wiring: other entry points", () => {
  it("MCP answers 404 for the Sidekick before loading or configuring it", () => {
    const mcp = read("src/mcp/index.ts");
    const route = mcp.split('express.post("/mcp/:agent"')[1]!;
    const refusal = route.indexOf("req.params.agent === SIDEKICK_AGENT_ID");
    expect(refusal).toBeGreaterThan(0);
    expect(refusal).toBeLessThan(route.indexOf("exuluApp.get().agent(req.params.agent)"));
    expect(route.slice(refusal, refusal + 200)).toContain("res.status(404)");
  });

  it("agentById and agentByIds hide the Sidekick from ineligible users", () => {
    const resolvers = read("src/graphql/resolvers/index.ts");
    const byId = resolvers.split("[`${tableNameSingular}ById`]")[1]!.split("[`${tableNameSingular}ByIds`]")[0]!;
    const byIds = resolvers.split("[`${tableNameSingular}ByIds`]")[1]!.split("[`${tableNameSingular}One`]")[0]!;
    expect(byId).toContain("hidesSidekick(result.id, context.user)");
    expect(byIds).toContain("hidesSidekick(agent.id, context.user)");
  });

  it("the tools resolver never offers the Sidekick as an agent tool", () => {
    const schemas = read("src/graphql/schemas/index.ts");
    const resolver = schemas.split('resolvers.Query["tools"]')[1]!.split("createAgentTool(")[0]!;
    expect(resolver).toContain("agent.id !== SIDEKICK_AGENT_ID");
  });

  it("createAgentTool returns nothing for the Sidekick", () => {
    expect(read("src/exulu/agent-as-tool.ts")).toContain("if (!agent || agent.id === SIDEKICK_AGENT_ID) {");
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
      /for \(const sidekickTool of collectSidekickTools\(agent, \{ approvedTools, context: sidekickContext \}\)\) \{\s*if \(!disabled\.has\(sidekickTool\.id\)\) \{/,
    );
  });

  it("ExuluApp registers the Sidekick only when licensed", () => {
    const app = read("src/exulu/app/index.ts");
    expect(app).toMatch(/if \(isSidekickLicensed\(\)\) \{\s*this\._agents\.push\(buildSidekickAgent\(config\)\);/);
  });
});
