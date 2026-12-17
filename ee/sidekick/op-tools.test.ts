/**
 * The six eval and routine tools side by side: each that changes or starts
 * something asks for approval on every call, and none acts on the Sidekick.
 */
import type { ExuluTool } from "@SRC/exulu/tool";

import { SIDEKICK_AGENT_ID } from "./access";
import { createSidekickEvalRunTool } from "./eval-run-tool";
import { createSidekickEvalSetTool } from "./eval-set-tool";
import type { SidekickOpOutput, SidekickProgress } from "./op-output";
import { createSidekickRoutineTools, routineSteps } from "./routine-tools";

const user = { id: 7, email: "a@example.com", role: { id: "r1", name: "builder", evals: "write", workflows: "write" } };
const ROUTINE = "22222222-2222-4222-8222-222222222222";
const SET = "33333333-3333-4333-8333-333333333333";
const SIDEKICK_UPPER = SIDEKICK_AGENT_ID.toUpperCase();

/** A stub `run` that reads a routine run by the Sidekick, and records every call. */
const stubRun = () => {
  const sources: string[] = [];
  const run = jest.fn(async (_user: unknown, source: string) => {
    sources.push(source);
    if (source.includes("workflow_templateById")) {
      return {
        data: {
          workflow_templateById: {
            id: ROUTINE,
            name: "Morning digest",
            agent: SIDEKICK_UPPER,
            queue: "workflows",
            auto_approve_tools: false,
            steps_json: routineSteps(["Summarise the news"]),
          },
        },
      } as any;
    }
    if (source.includes("queues {")) return { data: { queues: [{ name: "workflows" }] } } as any;
    if (source.includes("test_casesPagination")) {
      return { data: { test_casesPagination: { items: [{ id: "c1", name: "Case", inputs: [], expected_output: "x" }] } } } as any;
    }
    if (source.includes("evals {")) return { data: { evals: { items: [{ id: "llm_as_judge" }] } } } as any;
    return { data: null } as any;
  });
  const mutations = () => sources.filter((s) => s.trimStart().startsWith("mutation"));
  return { run, sources, mutations };
};

const allTools = (stub: ReturnType<typeof stubRun>): ExuluTool[] => [
  createSidekickEvalSetTool({ run: stub.run as any }),
  createSidekickEvalRunTool({ run: stub.run as any, sleep: async () => {}, now: () => 0 }),
  ...createSidekickRoutineTools({ run: stub.run as any, sleep: async () => {}, now: () => 0, timezone: () => "Europe/Berlin" }),
];

const toolOf = (list: ExuluTool[], id: string) => {
  const found = list.find((t) => t.id === id);
  if (!found) throw new Error(`no tool ${id}`);
  return found;
};

/** The final value of a call, whether execute returns a value or an async generator. */
const finalOf = async (tool: ExuluTool, params: Record<string, unknown>): Promise<SidekickOpOutput> => {
  const result = (tool.tool as any).execute({ user, ...params }, {});
  if (result && typeof result[Symbol.asyncIterator] === "function") {
    const values: Array<SidekickOpOutput | SidekickProgress> = [];
    for await (const value of result) values.push(value);
    return values[values.length - 1] as SidekickOpOutput;
  }
  return (await result) as SidekickOpOutput;
};

const OP_TOOL_IDS = [
  "sidekick_eval_set_save",
  "sidekick_eval_run",
  "sidekick_routine_save",
  "sidekick_routine_schedule",
  "sidekick_routine_run",
  "sidekick_routine_email_trigger",
];

describe("the eval and routine tools", () => {
  it("are the six tools", () => {
    expect(allTools(stubRun()).map((t) => t.id)).toEqual(OP_TOOL_IDS);
  });

  it.each(OP_TOOL_IDS)("%s asks for approval on every call", (id) => {
    const tool = toolOf(allTools(stubRun()), id);
    expect(tool.needsApproval).toBe(true);
    expect(tool.alwaysAskWhen?.({})).toBe(true);
  });

  it.each([
    ["sidekick_eval_run", { evalSetId: SET, agentId: SIDEKICK_UPPER }],
    ["sidekick_routine_save", { name: "R", agentId: SIDEKICK_UPPER, steps: ["a"] }],
  ])("%s refuses the Sidekick as agentId, in upper case, before reading anything", async (id, params) => {
    const stub = stubRun();
    const out = await finalOf(toolOf(allTools(stub), id), params);
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toMatch(/Sidekick/);
    expect(stub.run).not.toHaveBeenCalled();
  });

  it.each([
    ["sidekick_routine_schedule", { routineId: ROUTINE, cron: "0 8 * * 1-5" }],
    ["sidekick_routine_run", { routineId: ROUTINE }],
    ["sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: true }],
  ])("%s refuses a routine whose agent is the Sidekick in upper case, and writes nothing", async (id, params) => {
    const stub = stubRun();
    const out = await finalOf(toolOf(allTools(stub), id), params);
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toMatch(/Sidekick/);
    expect(stub.mutations()).toEqual([]);
  });

  it("sidekick_eval_set_save names no agent, so there is no agent to refuse", () => {
    const shape = (toolOf(allTools(stubRun()), "sidekick_eval_set_save").inputSchema as any).shape;
    expect(Object.keys(shape).sort()).toEqual(["cases", "description", "evalSetId", "name"]);
  });
});
