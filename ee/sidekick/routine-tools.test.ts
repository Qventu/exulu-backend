import { parse, validate, type GraphQLInputObjectType } from "graphql";

import { createSDL } from "@SRC/graphql/schemas/index";
import { jobResultsSchema, rolesSchema, workflowTemplatesSchema } from "@EE/schemas";
import { addCoreFields, coreSchemas } from "@SRC/postgres/core-schema";

import { SIDEKICK_AGENT_ID } from "./access";
import type { SidekickOpOutput, SidekickProgress } from "./op-output";
import {
  CREATE_WORKFLOW_TEMPLATE,
  createSidekickRoutineTools,
  DEFAULT_EMAIL_TRIGGER_CONFIG,
  DELETE_WORKFLOW_SCHEDULE,
  GET_AGENT_FOR_ROUTINE,
  GET_AVAILABLE_QUEUES,
  GET_WORKFLOW_SCHEDULE,
  GET_WORKFLOW_TEMPLATE_BY_ID,
  GET_WORKFLOW_TRIGGERS,
  placeholdersIn,
  ROUTINE_MAX_WAIT_MS,
  ROUTINE_NOT_STARTED_MS,
  ROUTINE_POLL_MS,
  ROUTINE_RUNS,
  ROUTINE_STEP_PLACEHOLDER,
  routineSteps,
  RUN_WORKFLOW,
  UPDATE_WORKFLOW_TEMPLATE,
  UPSERT_WORKFLOW_EMAIL_TRIGGER,
  UPSERT_WORKFLOW_SCHEDULE,
} from "./routine-tools";

const user = { id: 7, email: "a@example.com", role: { id: "r1", name: "builder", workflows: "write" } };
const AGENT = "11111111-1111-4111-8111-111111111111";
const ROUTINE = "22222222-2222-4222-8222-222222222222";

type Call = { source: string; variables?: Record<string, any> };
type Out = SidekickOpOutput | SidekickProgress;

const storedRoutine = (fields: Record<string, unknown> = {}) => ({
  id: ROUTINE,
  name: "Morning digest",
  agent: AGENT,
  queue: "workflows",
  description: "Daily",
  auto_approve_tools: false,
  steps_json: routineSteps(["Summarise the news"]),
  ...fields,
});

type Handlers = {
  agent?: () => unknown;
  queues?: string[] | (() => unknown);
  routine?: () => unknown;
  create?: (variables: any) => unknown;
  update?: (variables: any) => unknown;
  scheduleRead?: () => unknown;
  scheduleUpsert?: () => unknown;
  scheduleDelete?: () => unknown;
  runWorkflow?: () => unknown;
  runs?: Array<unknown[] | (() => unknown)>;
  triggers?: () => unknown;
  triggerUpsert?: (variables: any) => unknown;
};

/** A stub `run` answering by root field; `runs` gives the rows of each successive poll (the last repeats). */
const stubRun = (h: Handlers = {}) => {
  const calls: Call[] = [];
  let poll = 0;
  const run = jest.fn(async (_user: unknown, source: string, variables?: Record<string, any>) => {
    calls.push({ source, variables });
    if (source.includes("agentById")) return (h.agent?.() ?? { data: { agentById: { id: AGENT, name: "Reporter" } } }) as any;
    if (source.includes("queues {")) {
      if (typeof h.queues === "function") return h.queues() as any;
      return { data: { queues: (h.queues ?? ["workflows"]).map((name) => ({ name })) } } as any;
    }
    if (source.includes("workflow_templateById")) return (h.routine?.() ?? { data: { workflow_templateById: storedRoutine() } }) as any;
    if (source.includes("workflow_templatesCreateOne"))
      return (h.create?.(variables) ?? { data: { workflow_templatesCreateOne: { item: { id: ROUTINE, name: variables?.name } } } }) as any;
    if (source.includes("workflow_templatesUpdateOneById"))
      return (h.update?.(variables) ?? { data: { workflow_templatesUpdateOneById: { item: { id: ROUTINE } } } }) as any;
    if (source.includes("upsertWorkflowSchedule"))
      return (h.scheduleUpsert?.() ?? { data: { upsertWorkflowSchedule: { status: "created" } } }) as any;
    if (source.includes("deleteWorkflowSchedule"))
      return (h.scheduleDelete?.() ?? { data: { deleteWorkflowSchedule: { status: "deleted" } } }) as any;
    if (source.includes("workflowSchedule("))
      return (h.scheduleRead?.() ?? { data: { workflowSchedule: { id: ROUTINE, schedule: null, next: null, iteration: null } } }) as any;
    if (source.includes("runWorkflow")) return (h.runWorkflow?.() ?? { data: { runWorkflow: { result: null, job: "job-1", metadata: null } } }) as any;
    if (source.includes("routineRuns")) {
      const runs = h.runs ?? [[]];
      const entry = runs[Math.min(poll, runs.length - 1)];
      poll += 1;
      if (typeof entry === "function") return entry() as any;
      return { data: { routineRuns: { items: entry, total: (entry as unknown[]).length } } } as any;
    }
    if (source.includes("upsertWorkflowEmailTrigger"))
      return (h.triggerUpsert?.(variables) ?? {
        data: { upsertWorkflowEmailTrigger: { id: "t1", workflow: ROUTINE, type: "email", enabled: variables?.enabled, config: variables?.config } },
      }) as any;
    if (source.includes("workflowTriggers")) return (h.triggers?.() ?? { data: { workflowTriggers: [] } }) as any;
    return { data: null } as any;
  });
  const mutations = () => calls.filter((c) => c.source.trimStart().startsWith("mutation"));
  return { run, calls, mutations };
};

/** A clock that only moves when the tool sleeps. */
const clock = (start = Date.parse("2026-12-17T12:00:00.000Z")) => {
  let t = start;
  return { now: () => t, sleep: jest.fn(async (ms: number) => void (t += ms)) };
};

const tools = (stub: ReturnType<typeof stubRun>, c = clock(), timezone = () => "Europe/Berlin") =>
  createSidekickRoutineTools({ run: stub.run, sleep: c.sleep, now: c.now, timezone });

const toolOf = (list: any[], id: string) => {
  const found = list.find((t) => t.id === id);
  if (!found) throw new Error(`no tool ${id}`);
  return found;
};

const call = async (stub: ReturnType<typeof stubRun>, id: string, params: Record<string, unknown>, actingUser: unknown = user) =>
  (await toolOf(tools(stub), id).tool.execute({ user: actingUser, ...params }, {})) as SidekickOpOutput;

const drain = async (tool: any, params: Record<string, unknown>, actingUser: unknown = user): Promise<Out[]> => {
  const out: Out[] = [];
  for await (const value of tool.tool.execute({ user: actingUser, ...params }, {})) out.push(value);
  return out;
};
const finalOf = (values: Out[]) => values[values.length - 1] as SidekickOpOutput;

const runRow = (fields: Record<string, unknown>) => ({
  id: "jr1",
  job_id: "job-1",
  state: "active",
  workflow: ROUTINE,
  session: "sess-1",
  error: null,
  createdAt: "2026-12-17T12:00:01.000Z",
  updatedAt: "2026-12-17T12:00:01.000Z",
  ...fields,
});

describe("placeholdersIn", () => {
  it("returns the names inside {…}, unique, in order", () => {
    expect(placeholdersIn(["Summarise {topic} for {name}", "then {topic}"])).toEqual(["topic", "name"]);
  });

  it("finds what the run's substitution pattern finds, and nothing in text without braces", () => {
    expect(placeholdersIn(["no placeholders", "{a b} and {}"])).toEqual(["a b"]);
  });
});

describe("routineSteps", () => {
  it("is a user message and a placeholder assistant message per step, in the routine editor's shape", () => {
    const steps = routineSteps(["a", "b"]) as any[];
    expect(steps).toHaveLength(4);
    expect(steps[0]).toEqual({ id: expect.any(String), role: "user", parts: [{ type: "text", text: "a" }] });
    expect(steps[1]).toEqual({
      id: expect.any(String),
      role: "assistant",
      metadata: { type: "placeholder" },
      parts: [{ type: "text", text: ROUTINE_STEP_PLACEHOLDER }],
    });
    expect(steps[2].parts[0].text).toBe("b");
    expect(steps[3].metadata).toEqual({ type: "placeholder" });
    expect(new Set(steps.map((s) => s.id)).size).toBe(4);
  });
});

describe("the four tools", () => {
  it("are the routine tools, each needing approval and always asking", () => {
    const list = createSidekickRoutineTools();
    expect(list.map((t) => t.id)).toEqual([
      "sidekick_routine_save",
      "sidekick_routine_schedule",
      "sidekick_routine_run",
      "sidekick_routine_email_trigger",
    ]);
    for (const t of list) {
      expect(t.category).toBe("sidekick");
      expect(t.needsApproval).toBe(true);
      expect(t.alwaysAskWhen?.({})).toBe(true);
    }
  });

  it("never throw: a rejecting run becomes an error", async () => {
    const run = jest.fn(async () => {
      throw new Error("db down");
    });
    const list = createSidekickRoutineTools({ run: run as any, sleep: async () => {}, now: () => 0 });
    for (const [id, params] of [
      ["sidekick_routine_save", { name: "R", agentId: AGENT, steps: ["a"] }],
      ["sidekick_routine_schedule", { routineId: ROUTINE }],
      ["sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: true }],
    ] as const) {
      const out = (await toolOf(list, id).tool.execute({ user, ...params }, {})) as SidekickOpOutput;
      expect(out.type).toBe("sidekick_error");
      expect(out.result).toContain("db down");
    }
    const values = await drain(toolOf(list, "sidekick_routine_run"), { routineId: ROUTINE });
    expect(finalOf(values).type).toBe("sidekick_error");
  });
});

describe("sidekick_routine_save", () => {
  it("two queues and none given → error listing both, no mutation", async () => {
    const stub = stubRun({ queues: ["alpha", "beta"] });
    const out = await call(stub, "sidekick_routine_save", { name: "R", agentId: AGENT, steps: ["a"] });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("alpha");
    expect(out.result).toContain("beta");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("no queue on the instance → routines cannot run here, no mutation", async () => {
    const stub = stubRun({ queues: [] });
    const out = await call(stub, "sidekick_routine_save", { name: "R", agentId: AGENT, steps: ["a"] });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toMatch(/routines cannot run on this instance/i);
    expect(stub.mutations()).toHaveLength(0);
  });

  it("an explicit queue that is not registered is refused naming the choices", async () => {
    const stub = stubRun({ queues: ["alpha", "beta"] });
    const out = await call(stub, "sidekick_routine_save", { name: "R", agentId: AGENT, steps: ["a"], queue: "gamma" });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("gamma");
    expect(out.result).toContain("alpha");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("create: the only queue, private rights, the creator's write grant, the steps; auto_approve_tools left out when not given", async () => {
    const stub = stubRun({ queues: ["workflows"] });
    const out = await call(stub, "sidekick_routine_save", { name: "Digest", description: "Daily", agentId: AGENT, steps: ["Summarise {topic}", "Shorten it"] });
    const [create] = stub.mutations();
    expect(stub.mutations()).toHaveLength(1);
    expect(create?.variables).toEqual({
      name: "Digest",
      description: "Daily",
      rights_mode: "private",
      RBAC: { users: [{ id: "7", rights: "write" }], roles: [] },
      agent: AGENT,
      steps_json: expect.any(Array),
      queue: "workflows",
    });
    expect(create?.variables?.steps_json).toHaveLength(4);
    expect(create?.variables?.steps_json[0].parts[0].text).toBe("Summarise {topic}");
    expect(out).toEqual({
      type: "sidekick_changed",
      action: "created",
      resource: { type: "routine", id: ROUTINE, label: "Digest" },
      changed: ["name", "description", "agent", "steps", "queue"],
      result: expect.stringContaining("Created routine \"Digest\""),
    });
    expect(out.result).toContain("{topic}");
    expect(out.result).not.toMatch(/every tool without asking/);
  });

  it("create with autoApproveTools: sends it and says the agent may use every tool without asking on every run", async () => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_save", { name: "R", agentId: AGENT, steps: ["a"], autoApproveTools: true });
    expect(stub.mutations()[0]?.variables?.auto_approve_tools).toBe(true);
    expect(out.result).toMatch(/may use every tool without asking on every run, including scheduled and e-mail-triggered runs/);
  });

  it("the Sidekick as agent (any case) → error, nothing read or written", async () => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_save", { name: "R", agentId: SIDEKICK_AGENT_ID.toUpperCase(), steps: ["a"] });
    expect(out.type).toBe("sidekick_error");
    expect(stub.run).not.toHaveBeenCalled();
  });

  it("an agent the user cannot read → no access, no mutation", async () => {
    const stub = stubRun({ agent: () => ({ data: { agentById: null } }) });
    const out = await call(stub, "sidekick_routine_save", { name: "R", agentId: AGENT, steps: ["a"] });
    expect(out.type).toBe("sidekick_no_access");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("update: sends only the changed field and keeps the stored queue", async () => {
    const stub = stubRun({ queues: ["workflows", "other"] });
    const out = await call(stub, "sidekick_routine_save", {
      routineId: ROUTINE,
      name: "Evening digest",
      agentId: AGENT,
      steps: ["Summarise the news"],
    });
    const [update] = stub.mutations();
    expect(stub.mutations()).toHaveLength(1);
    expect(update?.variables).toEqual({ id: ROUTINE, name: "Evening digest" });
    expect(out).toMatchObject({ type: "sidekick_changed", action: "updated", changed: ["name"] });
  });

  it("update: a routine without a queue gets the only queue", async () => {
    const stub = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ queue: null }) } }) });
    await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: AGENT, steps: ["Summarise the news"] });
    expect(stub.mutations()[0]?.variables).toEqual({ id: ROUTINE, queue: "workflows" });
  });

  it("update: stored steps that differ only by surrounding whitespace are not rewritten", async () => {
    const stub = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ steps_json: routineSteps(["  Summarise the news \n"]) }) } }) });
    await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Renamed", agentId: AGENT, steps: ["Summarise the news"] });
    expect(stub.mutations()[0]?.variables).toEqual({ id: ROUTINE, name: "Renamed" });
  });

  it("update without steps on a routine with an attachment step: name-only change, steps_json untouched", async () => {
    const steps = [{ id: "u1", role: "user", parts: [{ type: "text", text: "Read this" }, { type: "file", url: "s3://x" }] }];
    const stub = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ steps_json: steps }) } }) });
    const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Renamed", agentId: AGENT });
    expect(stub.mutations()).toHaveLength(1);
    expect(stub.mutations()[0]?.variables).toEqual({ id: ROUTINE, name: "Renamed" });
    expect(out).toMatchObject({ type: "sidekick_changed", action: "updated", changed: ["name"] });
  });

  describe("queue change of a routine with a schedule", () => {
    const withSchedule = () => ({ data: { workflowSchedule: { id: ROUTINE, schedule: "0 8 * * *", next: "2026-12-18T07:00:00.000Z", iteration: 3 } } });

    it("with a schedule → error saying how to proceed, no mutation", async () => {
      const stub = stubRun({ queues: ["workflows", "other"], scheduleRead: withSchedule });
      const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: AGENT, queue: "other" });
      expect(out.type).toBe("sidekick_error");
      expect(out.result).toContain("has a schedule");
      expect(out.result).toMatch(/remove the schedule[^.]*, change the queue, then set the schedule again/);
      expect(out.result).toContain("Nothing was changed");
      expect(stub.mutations()).toHaveLength(0);
      expect(stub.calls.find((c) => c.source.includes("workflowSchedule("))?.variables).toEqual({ workflow: ROUTINE });
    });

    it("a schedule read that fails → error saying why, no mutation", async () => {
      const stub = stubRun({ queues: ["workflows", "other"], scheduleRead: () => ({ errors: [{ message: "Access denied" }] }) });
      const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: AGENT, queue: "other" });
      expect(out.type).toBe("sidekick_error");
      expect(out.result).toMatch(/could not be checked/);
      expect(out.result).toContain("nothing was changed");
      expect(stub.mutations()).toHaveLength(0);
    });

    it("without a schedule → the queue change goes through", async () => {
      const stub = stubRun({ queues: ["workflows", "other"] });
      const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: AGENT, queue: "other" });
      expect(stub.calls.some((c) => c.source.includes("workflowSchedule("))).toBe(true);
      expect(stub.mutations()[0]?.variables).toEqual({ id: ROUTINE, queue: "other" });
      expect(out).toMatchObject({ type: "sidekick_changed", changed: ["queue"] });
    });

    it("an update that keeps the queue does not read the schedule", async () => {
      const stub = stubRun({ queues: ["workflows", "other"], scheduleRead: withSchedule });
      const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Renamed", agentId: AGENT, queue: "workflows" });
      expect(stub.calls.some((c) => c.source.includes("workflowSchedule("))).toBe(false);
      expect(out).toMatchObject({ type: "sidekick_changed", changed: ["name"] });
    });
  });

  describe("an update to a routine that runs unattended says what is live", () => {
    const withSchedule = () => ({ data: { workflowSchedule: { id: ROUTINE, schedule: "0 8 * * 1-5", next: "2026-12-18T07:00:00.000Z", iteration: 3 } } });
    const enabledTrigger = () => ({ data: { workflowTriggers: [{ id: "t1", workflow: ROUTINE, type: "email", enabled: true, config: {} }] } });

    it("new steps on a routine with a schedule name the schedule", async () => {
      const stub = stubRun({ scheduleRead: withSchedule });
      const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: AGENT, steps: ["Summarise the weather"] });
      expect(out.type).toBe("sidekick_changed");
      expect(out.result).toContain('This routine runs on schedule "0 8 * * 1-5" (server time, Europe/Berlin), next run 2026-12-18T07:00:00.000Z (UTC)');
      expect(out.result).toMatch(/next scheduled run uses these changes/);
      expect(out.result).not.toMatch(/e-mail trigger is on/);
    });

    it("new steps on a routine with an enabled e-mail trigger name the trigger", async () => {
      const stub = stubRun({ triggers: enabledTrigger });
      const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: AGENT, steps: ["Summarise the weather"] });
      expect(out.result).toContain("Its e-mail trigger is on: the next e-mail starts a run with these changes.");
      expect(out.result).not.toMatch(/runs on schedule/);
    });

    it("a disabled e-mail trigger and no schedule add nothing", async () => {
      const stub = stubRun({ triggers: () => ({ data: { workflowTriggers: [{ id: "t1", type: "email", enabled: false, config: {} }] } }) });
      const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: AGENT, autoApproveTools: true });
      expect(out.result).not.toMatch(/runs on schedule|e-mail trigger is on|could not check/);
    });

    it("an agent change reads both; failing reads still save and say it could not check", async () => {
      const OTHER = "33333333-3333-4333-8333-333333333333";
      const stub = stubRun({ scheduleRead: () => ({ errors: [{ message: "Access denied" }] }), triggers: () => ({ errors: [{ message: "Access denied" }] }) });
      const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: OTHER });
      expect(stub.mutations()[0]?.variables).toEqual({ id: ROUTINE, agent: OTHER });
      expect(out.type).toBe("sidekick_changed");
      expect(out.result).toMatch(/could not check whether this routine is scheduled or triggered by e-mail/);
    });

    it("a name-only update does not read the schedule or the triggers", async () => {
      const stub = stubRun({ scheduleRead: withSchedule, triggers: enabledTrigger });
      const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Renamed", agentId: AGENT });
      expect(stub.calls.some((c) => c.source.includes("workflowSchedule(") || c.source.includes("workflowTriggers"))).toBe(false);
      expect(out.result).not.toMatch(/runs on schedule|e-mail trigger is on/);
    });
  });

  it("update without steps: a queue-only change", async () => {
    const stub = stubRun({ queues: ["workflows", "other"] });
    await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: AGENT, queue: "other" });
    expect(stub.mutations()[0]?.variables).toEqual({ id: ROUTINE, queue: "other" });
  });

  it("create without steps → validation error, nothing read or written", async () => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_save", { name: "R", agentId: AGENT });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toMatch(/steps: a new routine \(no routineId\) needs 1 to 10 steps/);
    expect(stub.run).not.toHaveBeenCalled();
  });

  it("create with autoApproveTools: false lists it as changed, since it is sent", async () => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_save", { name: "R", agentId: AGENT, steps: ["a"], autoApproveTools: false });
    expect(stub.mutations()[0]?.variables?.auto_approve_tools).toBe(false);
    expect(out).toMatchObject({ changed: ["name", "agent", "steps", "queue", "auto_approve_tools"] });
  });

  it("update: changed steps are rewritten in the editor's shape", async () => {
    const stub = stubRun();
    await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: AGENT, steps: ["Summarise sport"] });
    const vars = stub.mutations()[0]?.variables;
    expect(Object.keys(vars ?? {})).toEqual(["id", "steps_json"]);
    expect(vars?.steps_json[0].parts[0].text).toBe("Summarise sport");
  });

  it("update: nothing differs → no mutation, says so", async () => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: AGENT, steps: ["Summarise the news"] });
    expect(stub.mutations()).toHaveLength(0);
    expect(out).toMatchObject({ type: "sidekick_changed", action: "updated", changed: [] });
  });

  it("update: a routine with attachments in its steps cannot have its steps replaced", async () => {
    const steps = [{ id: "u1", role: "user", parts: [{ type: "text", text: "Read this" }, { type: "file", url: "s3://x" }] }];
    const stub = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ steps_json: steps }) } }) });
    const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "Morning digest", agentId: AGENT, steps: ["Something else"] });
    expect(out.type).toBe("sidekick_error");
    expect(stub.mutations()).toHaveLength(0);
    // The same texts are not a change, so other fields can still be changed.
    const keep = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ steps_json: steps }) } }) });
    await call(keep, "sidekick_routine_save", { routineId: ROUTINE, name: "Renamed", agentId: AGENT, steps: ["Read this"] });
    expect(keep.mutations()[0]?.variables).toEqual({ id: ROUTINE, name: "Renamed" });
  });

  it("update of a routine the user cannot read → no access", async () => {
    const stub = stubRun({ routine: () => ({ data: { workflow_templateById: null } }) });
    const out = await call(stub, "sidekick_routine_save", { routineId: ROUTINE, name: "R", agentId: AGENT, steps: ["a"] });
    expect(out.type).toBe("sidekick_no_access");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("a GraphQL access refusal on create → no access", async () => {
    const stub = stubRun({ create: () => ({ errors: [{ message: "Insufficient permissions to create" }] }) });
    const out = await call(stub, "sidekick_routine_save", { name: "R", agentId: AGENT, steps: ["a"] });
    expect(out.type).toBe("sidekick_no_access");
  });

  it("11 steps are refused by the schema", async () => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_save", { name: "R", agentId: AGENT, steps: Array.from({ length: 11 }, (_, i) => `s${i}`) });
    expect(out.type).toBe("sidekick_error");
    expect(stub.run).not.toHaveBeenCalled();
  });
});

describe("sidekick_routine_schedule", () => {
  const schedule = (stub: ReturnType<typeof stubRun>) => toolOf(tools(stub), "sidekick_routine_schedule");

  it("approval is asked for set and remove, not for a read", async () => {
    const t = schedule(stubRun());
    expect(await t.needsApprovalFn({ routineId: ROUTINE }, { toolCallId: "1", messages: [] })).toBe(false);
    expect(await t.needsApprovalFn({ routineId: ROUTINE, remove: false }, { toolCallId: "1", messages: [] })).toBe(false);
    expect(await t.needsApprovalFn({ routineId: ROUTINE, cron: "0 8 * * *" }, { toolCallId: "1", messages: [] })).toBe(true);
    expect(await t.needsApprovalFn({ routineId: ROUTINE, remove: true }, { toolCallId: "1", messages: [] })).toBe(true);
  });

  it("read: returns action read with the schedule, next run and the server timezone", async () => {
    const stub = stubRun({
      scheduleRead: () => ({ data: { workflowSchedule: { id: ROUTINE, schedule: "0 8 * * *", next: "2026-12-18T07:00:00.000Z", iteration: null } } }),
    });
    const out = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE });
    expect(out).toEqual({
      type: "sidekick_schedule",
      action: "read",
      resource: { type: "routine", id: ROUTINE, label: "Morning digest" },
      schedule: "0 8 * * *",
      next: "2026-12-18T07:00:00.000Z",
      timezone: "Europe/Berlin",
      result: expect.stringContaining("server time (Europe/Berlin)"),
    });
    expect(out.result).toContain("next run 2026-12-18T07:00:00.000Z (UTC)");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("read without a schedule says so", async () => {
    const out = await call(stubRun(), "sidekick_routine_schedule", { routineId: ROUTINE });
    expect(out).toMatchObject({ type: "sidekick_schedule", action: "read", schedule: null, next: null });
    expect(out.result).toMatch(/no schedule/);
  });

  it("the timezone defaults to the process's resolved timezone", async () => {
    const stub = stubRun();
    const t = toolOf(createSidekickRoutineTools({ run: stub.run }), "sidekick_routine_schedule");
    const out = await t.tool.execute({ user, routineId: ROUTINE }, {});
    expect(out.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("a step with {topic} → error naming topic, no mutation", async () => {
    const stub = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ steps_json: routineSteps(["News on {topic}"]) }) } }) });
    const out = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE, cron: "0 8 * * *" });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("topic");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("e-mail placeholders block a schedule too: scheduled runs get no values", async () => {
    const stub = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ steps_json: routineSteps(["Answer {email_body}"]) }) } }) });
    const out = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE, cron: "0 8 * * *" });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("email_body");
  });

  it.each(["0 8 * *", "0 0 8 * * *", "61 * * * *", "every day"])("the cron %p is refused, no mutation", async (cron) => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE, cron });
    expect(out.type).toBe("sidekick_error");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("a routine without a registered queue cannot be scheduled", async () => {
    for (const routine of [storedRoutine({ queue: null }), storedRoutine({ queue: "gone" })]) {
      const stub = stubRun({ routine: () => ({ data: { workflow_templateById: routine } }) });
      const out = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE, cron: "0 8 * * *" });
      expect(out.type).toBe("sidekick_error");
      expect(out.result).toMatch(/queue/);
      expect(stub.mutations()).toHaveLength(0);
    }
  });

  it("set: upsert then read back, action set with next, in server time, running as the approving user", async () => {
    const stub = stubRun({
      scheduleRead: () => ({ data: { workflowSchedule: { id: ROUTINE, schedule: "30 7 * * 1-5", next: "2026-12-18T06:30:00.000Z", iteration: null } } }),
    });
    const out = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE, cron: "30 7 * * 1-5" });
    const order = stub.calls.map((c) => (c.source.includes("upsertWorkflowSchedule") ? "upsert" : c.source.includes("workflowSchedule(") ? "read" : "other"));
    expect(order.indexOf("upsert")).toBeGreaterThan(-1);
    expect(order.lastIndexOf("read")).toBeGreaterThan(order.indexOf("upsert"));
    expect(stub.mutations()[0]?.variables).toEqual({ workflow: ROUTINE, schedule: "30 7 * * 1-5" });
    expect(out).toMatchObject({
      type: "sidekick_schedule",
      action: "set",
      schedule: "30 7 * * 1-5",
      next: "2026-12-18T06:30:00.000Z",
      timezone: "Europe/Berlin",
    });
    expect(out.result).toContain("server time (Europe/Berlin)");
    expect(out.result).toContain("next run 2026-12-18T06:30:00.000Z (UTC)");
    expect(out.result).toMatch(/as you/);
  });

  it("set without a role is refused: the worker would refuse every scheduled run", async () => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE, cron: "0 8 * * *" }, { id: 7, super_admin: true });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toMatch(/no role/);
    expect(stub.mutations()).toHaveLength(0);
  });

  it("remove: deletes and returns action removed", async () => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE, remove: true });
    expect(stub.mutations()[0]?.source).toContain("deleteWorkflowSchedule");
    expect(out).toMatchObject({ type: "sidekick_schedule", action: "removed", schedule: null, next: null });
    expect(out.result).toMatch(/removed/);
  });

  it("remove when there was none says nothing was removed", async () => {
    const stub = stubRun({ scheduleDelete: () => ({ data: { deleteWorkflowSchedule: { status: "not found" } } }) });
    const out = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE, remove: true });
    expect(out).toMatchObject({ type: "sidekick_schedule", action: "removed" });
    // The frontend's sidekick-op-card.tsx (isNothingRemoved) recognises a removal that
    // found nothing by this exact ending, with action "removed"; change both together.
    expect(out.action).toBe("removed");
    expect(out.result).toBe('Routine "Morning digest" had no schedule; nothing was removed.');
    expect(out.result.endsWith(" had no schedule; nothing was removed.")).toBe(true);
  });

  it("cron and remove together are refused", async () => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE, cron: "0 8 * * *", remove: true });
    expect(out.type).toBe("sidekick_error");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("a routine of the Sidekick is refused a schedule", async () => {
    const stub = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ agent: SIDEKICK_AGENT_ID.toUpperCase() }) } }) });
    const out = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE, cron: "0 8 * * *" });
    expect(out.type).toBe("sidekick_error");
    expect(stub.mutations()).toHaveLength(0);
  });

  it("a routine of the Sidekick can still have its schedule read and removed", async () => {
    const sidekickRoutine = () => ({ data: { workflow_templateById: storedRoutine({ agent: SIDEKICK_AGENT_ID }) } });
    const stub = stubRun({
      routine: sidekickRoutine,
      scheduleRead: () => ({ data: { workflowSchedule: { id: ROUTINE, schedule: "0 8 * * *", next: null, iteration: null } } }),
    });
    const read = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE });
    expect(read).toMatchObject({ type: "sidekick_schedule", action: "read", schedule: "0 8 * * *" });
    const removed = await call(stub, "sidekick_routine_schedule", { routineId: ROUTINE, remove: true });
    expect(removed).toMatchObject({ type: "sidekick_schedule", action: "removed" });
    expect(stub.mutations().map((m) => m.source.includes("deleteWorkflowSchedule"))).toEqual([true]);
  });
});

describe("sidekick_routine_run", () => {
  const runTool = (stub: ReturnType<typeof stubRun>, c = clock()) => toolOf(tools(stub, c), "sidekick_routine_run");

  it("a missing variable → error naming it, runWorkflow not called", async () => {
    const stub = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ steps_json: routineSteps(["News on {topic} for {who}"]) }) } }) });
    const values = await drain(runTool(stub), { routineId: ROUTINE, variables: { who: "me", topic: "" } });
    expect(values).toHaveLength(1);
    expect(finalOf(values).type).toBe("sidekick_error");
    expect(finalOf(values).result).toContain("topic");
    expect(finalOf(values).result).not.toContain("who,");
    expect(stub.calls.some((c) => c.source.includes("runWorkflow"))).toBe(false);
  });

  it("e-mail placeholders need values in a manual run", async () => {
    const stub = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ steps_json: routineSteps(["Answer {email_body}"]) }) } }) });
    const values = await drain(runTool(stub), { routineId: ROUTINE });
    expect(finalOf(values).type).toBe("sidekick_error");
    expect(finalOf(values).result).toContain("email_body");
    expect(stub.calls.some((c) => c.source.includes("runWorkflow"))).toBe(false);
  });

  it("without a role → error before anything is read or queued", async () => {
    const stub = stubRun();
    const values = await drain(runTool(stub), { routineId: ROUTINE }, { id: 7, super_admin: true });
    expect(finalOf(values).type).toBe("sidekick_error");
    expect(finalOf(values).result).toMatch(/no role/);
    expect(stub.run).not.toHaveBeenCalled();
  });

  it("a routine of the Sidekick is refused before anything is queued", async () => {
    const stub = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ agent: SIDEKICK_AGENT_ID }) } }) });
    const values = await drain(runTool(stub), { routineId: ROUTINE });
    expect(finalOf(values).type).toBe("sidekick_error");
    expect(stub.calls.some((c) => c.source.includes("runWorkflow"))).toBe(false);
  });

  it("drains to completed: progress on each state change, final run output with the session", async () => {
    const stub = stubRun({
      routine: () => ({ data: { workflow_templateById: storedRoutine({ steps_json: routineSteps(["News on {topic}"]) }) } }),
      runs: [[], [runRow({ state: "active" })], [runRow({ state: "active" })], [runRow({ state: "completed" })]],
    });
    const values = await drain(runTool(stub), { routineId: ROUTINE, variables: { topic: "sport" } });
    const runCall = stub.calls.find((c) => c.source.includes("runWorkflow"));
    expect(runCall?.variables).toEqual({ id: ROUTINE, variables: { topic: "sport" } });
    const progress = values.slice(0, -1);
    expect(progress.every((v) => v.type === "sidekick_routine_progress")).toBe(true);
    expect(progress.map((p: any) => p.state)).toEqual(["queued", "active", "completed"]);
    expect(progress[0]).toEqual({ type: "sidekick_routine_progress", routineId: ROUTINE, state: "queued" });
    expect(finalOf(values)).toEqual({
      type: "sidekick_routine_run",
      resource: { type: "routine", id: ROUTINE, label: "Morning digest" },
      state: "completed",
      sessionId: "sess-1",
      result: expect.stringContaining("completed"),
    });
    const poll = stub.calls.find((c) => c.source.includes("routineRuns"));
    expect(poll?.variables).toMatchObject({ workflow: ROUTINE, from: expect.any(String) });
  });

  it("matches its own run by job id, not an older run of the routine", async () => {
    const stub = stubRun({
      runs: [[runRow({ id: "old", job_id: "job-0", state: "failed", createdAt: "2026-12-17T12:00:05.000Z" })], [runRow({ state: "completed" })]],
    });
    const values = await drain(runTool(stub), { routineId: ROUTINE });
    expect(finalOf(values)).toMatchObject({ type: "sidekick_routine_run", state: "completed" });
  });

  it("without a job id: started but not followed, ends as running pointing to the Routines screen, nothing polled", async () => {
    const stub = stubRun({
      runWorkflow: () => ({ data: { runWorkflow: { result: null, job: null, metadata: null } } }),
      runs: [[runRow({ id: "other", job_id: "y", state: "completed", createdAt: "2026-12-17T12:00:03.000Z" })]],
    });
    const out = finalOf(await drain(runTool(stub), { routineId: ROUTINE }));
    expect(out).toEqual({
      type: "sidekick_routine_run",
      resource: { type: "routine", id: ROUTINE, label: "Morning digest" },
      state: "running",
      result: expect.stringContaining("cannot be followed from here"),
    });
    expect(out.result).toContain(`/workflows/${ROUTINE}`);
    expect(stub.calls.some((c) => c.source.includes("routineRuns"))).toBe(false);
  });

  it("lists only runs created from shortly before the call, so a busy routine cannot push this run off the page", async () => {
    const stub = stubRun({ runs: [[runRow({ state: "completed" })]] });
    await drain(runTool(stub), { routineId: ROUTINE });
    const poll = stub.calls.find((c) => c.source.includes("routineRuns"));
    const from = Date.parse(poll?.variables?.from);
    const start = Date.parse("2026-12-17T12:00:00.000Z");
    expect(from).toBeLessThan(start);
    expect(start - from).toBeLessThanOrEqual(5 * 60_000);
  });

  it("drains to failed with the row's error message", async () => {
    const stub = stubRun({ runs: [[runRow({ state: "failed", error: { message: "Agent exploded", stack: "at x" } })]] });
    const values = await drain(runTool(stub), { routineId: ROUTINE });
    const out = finalOf(values);
    expect(out).toMatchObject({ type: "sidekick_routine_run", state: "failed", error: "Agent exploded" });
    expect(out.result).toContain("Agent exploded");
    expect(JSON.stringify(out)).not.toContain("at x");
  });

  it("waiting for approval: says a tool asked, where to approve, and what automatic approval implies", async () => {
    const stub = stubRun({ runs: [[runRow({ state: "waiting_approval" })]] });
    const out = finalOf(await drain(runTool(stub), { routineId: ROUTINE }));
    expect(out).toMatchObject({ type: "sidekick_routine_run", state: "waiting_approval" });
    expect(out.result).toMatch(/asked for approval/);
    expect(out.result).toMatch(/Routines screen/);
    expect(out.result).toMatch(/every tool without asking on every run, including scheduled and e-mail-triggered runs/);
  });

  it("no run row within the not-started window → not_started", async () => {
    const c = clock();
    const stub = stubRun({ runs: [[]] });
    const values = await drain(runTool(stub, c), { routineId: ROUTINE });
    const out = finalOf(values);
    expect(out).toMatchObject({ type: "sidekick_routine_run", state: "not_started" });
    expect(out.result).toMatch(/may still start/);
    expect(out.result).toContain(`/workflows/${ROUTINE}`);
    expect(c.now() - Date.parse("2026-12-17T12:00:00.000Z")).toBeGreaterThanOrEqual(ROUTINE_NOT_STARTED_MS);
    expect(c.now() - Date.parse("2026-12-17T12:00:00.000Z")).toBeLessThan(ROUTINE_NOT_STARTED_MS + 2 * ROUTINE_POLL_MS);
  });

  it("still active when the time is up → running", async () => {
    const c = clock();
    const stub = stubRun({ runs: [[runRow({ state: "active" })]] });
    const out = finalOf(await drain(runTool(stub, c), { routineId: ROUTINE }));
    expect(out).toMatchObject({ type: "sidekick_routine_run", state: "running", sessionId: "sess-1" });
    expect(out.result).toMatch(/still running/);
    expect(c.sleep).toHaveBeenCalledWith(ROUTINE_POLL_MS);
    expect(c.now() - Date.parse("2026-12-17T12:00:00.000Z")).toBeGreaterThanOrEqual(ROUTINE_MAX_WAIT_MS);
  });

  it("a cancelled run ends the wait as failed, saying it was cancelled", async () => {
    const stub = stubRun({ runs: [[runRow({ state: "cancelled" })]] });
    const out = finalOf(await drain(runTool(stub), { routineId: ROUTINE }));
    expect(out).toMatchObject({ state: "failed", error: "The run was cancelled." });
  });

  it("two failed polls are tolerated, the third ends the wait naming the queued run", async () => {
    const fail = () => ({ errors: [{ message: "connection reset" }] });
    const ok = stubRun({ runs: [fail, fail, [runRow({ state: "completed" })]] });
    expect(finalOf(await drain(runTool(ok), { routineId: ROUTINE }))).toMatchObject({ state: "completed" });
    const bad = stubRun({ runs: [fail, fail, fail] });
    const out = finalOf(await drain(runTool(bad), { routineId: ROUTINE }));
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toMatch(/was started/);
    expect(out.result).toContain("connection reset");
  });

  it("runWorkflow refused → its error, nothing polled", async () => {
    const stub = stubRun({ runWorkflow: () => ({ errors: [{ message: "No queue selected for routine (workflow) execution. Routines require a queue." }] }) });
    const values = await drain(runTool(stub), { routineId: ROUTINE });
    expect(finalOf(values).type).toBe("sidekick_error");
    expect(finalOf(values).result).toContain("Routines require a queue");
    expect(stub.calls.some((c) => c.source.includes("routineRuns"))).toBe(false);
  });

  it("an aborted chat stops watching and says the run may still finish", async () => {
    const controller = new AbortController();
    const stub = stubRun({ runs: [[runRow({ state: "active" })]] });
    const t = runTool(stub);
    const out: Out[] = [];
    for await (const v of t.tool.execute({ user, routineId: ROUTINE }, { abortSignal: controller.signal })) {
      out.push(v);
      controller.abort();
    }
    expect(finalOf(out).type).toBe("sidekick_error");
    expect(finalOf(out).result).toMatch(/stopped watching/);
  });
});

describe("sidekick_routine_email_trigger", () => {
  const existingTrigger = (config: Record<string, unknown>, fields: Record<string, unknown> = {}) => ({
    data: {
      workflowTriggers: [
        { id: "t1", workflow: ROUTINE, type: "email", enabled: false, has_webhook: true, config, webhook_url: "https://x/webhooks/routine/SECRET", ...fields },
      ],
    },
  });

  it("the documents it sends select no webhook_url and no secret field", () => {
    for (const doc of [GET_WORKFLOW_TRIGGERS, UPSERT_WORKFLOW_EMAIL_TRIGGER]) {
      expect(doc).not.toContain("webhook_url");
      expect(doc).not.toMatch(/secret/i);
    }
  });

  it("a response carrying a webhook_url never reaches the output", async () => {
    const stub = stubRun({
      triggers: () => existingTrigger({ allowed_senders: [] }),
      triggerUpsert: (v) => ({
        data: { upsertWorkflowEmailTrigger: { id: "t1", enabled: v.enabled, config: v.config, webhook_url: "https://x/webhooks/routine/SECRET", signing_secret_once: "ONCE" } },
      }),
    });
    const out = await call(stub, "sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: true });
    expect(out.type).toBe("sidekick_changed");
    expect(JSON.stringify(out)).not.toContain("SECRET");
    expect(JSON.stringify(out)).not.toContain("webhook");
    expect(JSON.stringify(out)).not.toContain("ONCE");
  });

  it("allowedSenders replaces only that config key", async () => {
    const config = { allowed_senders: ["old@example.com"], filters: [{ field: "subject", pattern: "invoice" }], filtered_run_retention: 50, rate_limit_per_hour: 5, sender_rate_limit_per_hour: 2 };
    const stub = stubRun({ triggers: () => existingTrigger(config) });
    const out = await call(stub, "sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: true, allowedSenders: ["boss@example.com", "*@example.org"] });
    expect(stub.mutations()[0]?.variables).toEqual({
      workflow: ROUTINE,
      enabled: true,
      config: { ...config, allowed_senders: ["boss@example.com", "*@example.org"] },
    });
    expect(out).toEqual({
      type: "sidekick_changed",
      action: "updated",
      resource: { type: "routine", id: ROUTINE, label: "Morning digest" },
      changed: ["email_trigger"],
      result: expect.stringContaining("boss@example.com, *@example.org"),
    });
    expect(out.result).toMatch(/\bon\b/);
    expect(out.result).toMatch(/Triggers section/);
  });

  it("a routine without a trigger starts from the e-mail tab's defaults; an empty list means anyone who knows the address", async () => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: true });
    expect(stub.mutations()[0]?.variables).toEqual({ workflow: ROUTINE, enabled: true, config: DEFAULT_EMAIL_TRIGGER_CONFIG });
    expect(DEFAULT_EMAIL_TRIGGER_CONFIG).toEqual({
      allowed_senders: [],
      filters: [],
      filtered_run_retention: 200,
      rate_limit_per_hour: 60,
      sender_rate_limit_per_hour: 10,
    });
    expect(out).toMatchObject({ type: "sidekick_changed", action: "created", changed: ["email_trigger"] });
    expect(out.result).toMatch(/anyone who knows the address/);
    expect(out.result).toMatch(/Triggers section of the routine on the Routines screen/);
    expect(out.result).toMatch(/as you/);
  });

  it("switching off a routine without a trigger sends no mutation and says nothing was changed", async () => {
    const stub = stubRun();
    const out = await call(stub, "sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: false });
    expect(stub.mutations()).toHaveLength(0);
    expect(out).toEqual({
      type: "sidekick_changed",
      action: "updated",
      resource: { type: "routine", id: ROUTINE, label: "Morning digest" },
      changed: [],
      result: expect.stringContaining("has no e-mail trigger"),
    });
    expect(out.result).toMatch(/nothing was changed/);
    expect(out.result).not.toMatch(/no longer|switched on again/);
  });

  it("switching off keeps the config and says it is off", async () => {
    const config = { ...DEFAULT_EMAIL_TRIGGER_CONFIG, allowed_senders: ["a@example.com"] };
    const stub = stubRun({ triggers: () => existingTrigger(config, { enabled: true }) });
    const out = await call(stub, "sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: false });
    expect(stub.mutations()[0]?.variables).toEqual({ workflow: ROUTINE, enabled: false, config });
    expect(out.result).toMatch(/\boff\b/);
  });

  it("e-mail placeholders do not block switching it on; other placeholders do", async () => {
    const ok = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ steps_json: routineSteps(["Reply to {email_from} about {email_subject}: {email_body}"]) }) } }) });
    expect((await call(ok, "sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: true })).type).toBe("sidekick_changed");
    const bad = stubRun({ routine: () => ({ data: { workflow_templateById: storedRoutine({ steps_json: routineSteps(["Reply in {language}"]) }) } }) });
    const out = await call(bad, "sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: true });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("language");
    expect(bad.mutations()).toHaveLength(0);
  });

  it("says that on a first switch-on leaving allowedSenders out means anyone may send", () => {
    const t = toolOf(tools(stubRun()), "sidekick_routine_email_trigger");
    const field = (t.inputSchema as any).shape.allowedSenders.description as string;
    expect(field).toMatch(/a routine without a trigger starts with an empty list \(anyone may send\)/);
    expect(field).not.toMatch(/^[^.]*\. Leave out to keep the current list\.$/);
    expect(t.description).toMatch(/The first time a routine's trigger is switched on, leaving allowedSenders out means anyone who knows the address may send/);
  });

  it("the save description says an update to a live routine names it, and a scheduled routine's queue stays", () => {
    const t = toolOf(tools(stubRun()), "sidekick_routine_save");
    expect(t.description).toMatch(/the result says what is live/);
    expect(t.description).toMatch(/remove the schedule, change the queue, then set the schedule again/);
  });

  it("a GraphQL refusal of the upsert is mapped", async () => {
    const stub = stubRun({ triggerUpsert: () => ({ errors: [{ message: "Email triggers require the queues entitlement." }] }) });
    const out = await call(stub, "sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: true });
    expect(out).toEqual({ type: "sidekick_error", result: "Email triggers require the queues entitlement." });
  });

  it("a routine of the Sidekick is refused switching the trigger on, but may switch it off", async () => {
    const sidekickRoutine = () => ({ data: { workflow_templateById: storedRoutine({ agent: SIDEKICK_AGENT_ID }) } });
    const on = stubRun({ routine: sidekickRoutine });
    const refused = await call(on, "sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: true });
    expect(refused.type).toBe("sidekick_error");
    expect(on.mutations()).toHaveLength(0);
    const off = stubRun({ routine: sidekickRoutine, triggers: () => existingTrigger(DEFAULT_EMAIL_TRIGGER_CONFIG, { enabled: true }) });
    const out = await call(off, "sidekick_routine_email_trigger", { routineId: ROUTINE, enabled: false });
    expect(out.type).toBe("sidekick_changed");
    expect(off.mutations()[0]?.variables).toMatchObject({ workflow: ROUTINE, enabled: false });
  });
});

describe("documents", () => {
  const core = coreSchemas.get();
  const quiet = jest.spyOn(console, "log").mockImplementation(() => {});
  const schema = createSDL(
    [
      core.usersSchema(),
      core.skillsSchema(),
      addCoreFields(rolesSchema),
      core.agentsSchema(),
      core.variablesSchema(),
      core.transcriptionJobsSchema(),
      addCoreFields(workflowTemplatesSchema),
      addCoreFields(jobResultsSchema),
    ],
    [],
    [],
    {} as any,
    [],
  );
  quiet.mockRestore();

  it.each([
    ["CreateWorkflowTemplate", CREATE_WORKFLOW_TEMPLATE],
    ["UpdateWorkflowTemplate", UPDATE_WORKFLOW_TEMPLATE],
    ["GetWorkflowTemplateById", GET_WORKFLOW_TEMPLATE_BY_ID],
    ["RunWorkflow", RUN_WORKFLOW],
    ["GetWorkflowSchedule", GET_WORKFLOW_SCHEDULE],
    ["UpsertWorkflowSchedule", UPSERT_WORKFLOW_SCHEDULE],
    ["DeleteWorkflowSchedule", DELETE_WORKFLOW_SCHEDULE],
    ["GetWorkflowTriggers", GET_WORKFLOW_TRIGGERS],
    ["UpsertWorkflowEmailTrigger", UPSERT_WORKFLOW_EMAIL_TRIGGER],
    ["GetAvailableQueues", GET_AVAILABLE_QUEUES],
    ["RoutineRuns", ROUTINE_RUNS],
    ["AgentForRoutine", GET_AGENT_FOR_ROUTINE],
  ])("%s is valid against the generated schema", (_name, source) => {
    expect(validate(schema, parse(source)).map((e) => e.message)).toEqual([]);
  });

  it("workflow_templateInput accepts queue and auto_approve_tools", () => {
    const input = schema.getType("workflow_templateInput") as GraphQLInputObjectType;
    const fields = input.getFields();
    expect(String(fields.queue?.type)).toBe("String");
    expect(String(fields.auto_approve_tools?.type)).toBe("Boolean");
  });
});
