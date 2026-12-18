/**
 * The Sidekick's routine tools, each sending the documents the Routines screens
 * send, as the acting user and after their approval:
 * - sidekick_routine_save: create a routine or change one;
 * - sidekick_routine_schedule: read, set or remove its schedule (a read needs no approval);
 * - sidekick_routine_run: run it once and wait for how it went (an async
 *   generator like sidekick_eval_run: progress values, the final value last);
 * - sidekick_routine_email_trigger: switch its inbound e-mail trigger on or off.
 *
 * A routine runs an agent unattended, so every check the platform would make
 * later (queue, role, placeholders, cron) is made here first, and every result
 * says only what the platform will really do.
 */
import { randomUUID } from "node:crypto";
// The check upsertWorkflowSchedule makes (src/graphql/schemas/index.ts imports the same function).
import { isValidCron } from "cron-validator";
import { z } from "zod";

import { ExuluTool } from "@SRC/exulu/tool";
import { runGraphqlAs } from "@SRC/graphql/in-process";
import { EMAIL_RUN_VARIABLES } from "@SRC/exulu/routines/flow-steps";

import { isSidekickAgentId } from "./access";
import { fromGraphqlErrors, isAccessRefusal, opError, opNoAccess, requireRole, type SidekickOpOutput, type SidekickProgress } from "./op-output";

type Run = typeof runGraphqlAs;
type ActingUser = Parameters<Run>[0];
type Deps = { run?: Run; sleep?: (ms: number) => Promise<void>; now?: () => number; timezone?: () => string };

/** How often the run is read. */
export const ROUTINE_POLL_MS = 3000;
/** Without a run row after this long, no worker has picked the run up. */
export const ROUTINE_NOT_STARTED_MS = 60_000;
/** The longest the run tool waits. */
export const ROUTINE_MAX_WAIT_MS = 5 * 60_000;
const MAX_POLL_FAILURES = 3;
/** The most runs a page lists (the resolver caps it at 100). */
const RUNS_LIMIT = 100;
/** How far before the call the run list starts, for clock skew between this process and the database. */
const RUNS_FROM_MARGIN_MS = 5 * 60_000;
const TEXT_LIMIT = 1500;

/** The routine editor's placeholder text (frontend workflows/components/routine-editor-dialog.tsx). */
export const ROUTINE_STEP_PLACEHOLDER = "Placeholder — the agent's generated response will appear here when the routine runs.";

/** What the e-mail tab sends for a new trigger (frontend workflows/[id]/sections/trigger-config.ts). */
export const DEFAULT_EMAIL_TRIGGER_CONFIG = {
  allowed_senders: [] as string[],
  filters: [] as unknown[],
  filtered_run_retention: 200,
  rate_limit_per_hour: 60,
  sender_rate_limit_per_hour: 10,
};

/* ---------------------------------------------------------------------------
 * GraphQL documents, copied with their field lists from the frontend's
 * app/(application)/workflows/queries.ts and lib/routine-runs/queries.ts.
 * Differences: the template documents also carry queue and
 * auto_approve_tools, and the trigger documents select no webhook_url and no
 * secret-related field, so neither can reach a tool output.
 * ------------------------------------------------------------------------- */

const RBAC_SELECTION = `
  type
  users { id rights }
  roles { id rights }
`;

export const GET_WORKFLOW_TEMPLATE_BY_ID = `
  query GetWorkflowTemplateById($id: ID!) {
    workflow_templateById(id: $id) {
      id
      name
      agent
      queue
      auto_approve_tools
      description
      rights_mode
      steps_json
      work_statuses
      variables
      createdAt
      updatedAt
      RBAC {
        ${RBAC_SELECTION}
      }
    }
  }
`;

export const CREATE_WORKFLOW_TEMPLATE = `
  mutation CreateWorkflowTemplate(
    $name: String!
    $description: String
    $rights_mode: String!
    $RBAC: RBACInput
    $agent: String!
    $steps_json: JSON!
    $queue: String
    $auto_approve_tools: Boolean
  ) {
    workflow_templatesCreateOne(
      input: {
        name: $name
        description: $description
        rights_mode: $rights_mode
        agent: $agent
        RBAC: $RBAC
        steps_json: $steps_json
        queue: $queue
        auto_approve_tools: $auto_approve_tools
      }
    ) {
      item {
        id
        name
        description
        rights_mode
        created_by
        variables
        RBAC {
          ${RBAC_SELECTION}
        }
        steps_json
        work_statuses
        createdAt
        agent
        queue
        auto_approve_tools
        updatedAt
      }
    }
  }
`;

export const UPDATE_WORKFLOW_TEMPLATE = `
  mutation UpdateWorkflowTemplate(
    $id: ID!
    $name: String
    $description: String
    $rights_mode: String
    $RBAC: RBACInput
    $steps_json: JSON
    $agent: String
    $queue: String
    $work_statuses: JSON
    $auto_approve_tools: Boolean
  ) {
    workflow_templatesUpdateOneById(
      id: $id
      input: {
        name: $name
        description: $description
        rights_mode: $rights_mode
        RBAC: $RBAC
        steps_json: $steps_json
        agent: $agent
        queue: $queue
        work_statuses: $work_statuses
        auto_approve_tools: $auto_approve_tools
      }
    ) {
      item {
        id
        name
        description
        created_by
        rights_mode
        agent
        queue
        auto_approve_tools
        variables
        RBAC {
          ${RBAC_SELECTION}
        }
        steps_json
        work_statuses
        createdAt
        updatedAt
      }
    }
  }
`;

export const RUN_WORKFLOW = `
  mutation RunWorkflow($id: ID!, $variables: JSON!) {
    runWorkflow(id: $id, variables: $variables) {
      result
      job
      metadata
    }
  }
`;

export const GET_WORKFLOW_SCHEDULE = `
  query GetWorkflowSchedule($workflow: ID!) {
    workflowSchedule(workflow: $workflow) {
      id
      schedule
      next
      iteration
    }
  }
`;

export const UPSERT_WORKFLOW_SCHEDULE = `
  mutation UpsertWorkflowSchedule($workflow: ID!, $schedule: String!) {
    upsertWorkflowSchedule(workflow: $workflow, schedule: $schedule) {
      status
    }
  }
`;

export const DELETE_WORKFLOW_SCHEDULE = `
  mutation DeleteWorkflowSchedule($workflow: ID!) {
    deleteWorkflowSchedule(workflow: $workflow) {
      status
    }
  }
`;

const WORKFLOW_TRIGGER_SELECTION = `
  id
  workflow
  type
  enabled
  has_webhook
  last_fired_at
  config
  run_as_user
  createdAt
  updatedAt
`;

export const GET_WORKFLOW_TRIGGERS = `
  query GetWorkflowTriggers($workflow: ID!) {
    workflowTriggers(workflow: $workflow) {
      ${WORKFLOW_TRIGGER_SELECTION}
    }
  }
`;

export const UPSERT_WORKFLOW_EMAIL_TRIGGER = `
  mutation UpsertWorkflowEmailTrigger(
    $workflow: ID!
    $enabled: Boolean!
    $config: JSON!
  ) {
    upsertWorkflowEmailTrigger(
      workflow: $workflow
      enabled: $enabled
      config: $config
    ) {
      ${WORKFLOW_TRIGGER_SELECTION}
    }
  }
`;

export const GET_AVAILABLE_QUEUES = `
  query GetAvailableQueues {
    queues {
      name
    }
  }
`;

export const ROUTINE_RUNS = `
  query RoutineRuns(
    $page: Int
    $limit: Int
    $workflow: ID
    $states: [String!]
    $triggers: [String!]
    $from: Date
    $to: Date
    $search: String
    $needsAttention: Boolean
    $workStatuses: [String!]
    $workStatusOpen: Boolean
  ) {
    routineRuns(
      page: $page
      limit: $limit
      workflow: $workflow
      states: $states
      triggers: $triggers
      from: $from
      to: $to
      search: $search
      needsAttention: $needsAttention
      workStatuses: $workStatuses
      workStatusOpen: $workStatusOpen
    ) {
      items {
        id
        job_id
        state
        trigger
        trigger_metadata
        session
        workflow
        workflowName
        agent
        error
        tries
        createdAt
        updatedAt
        inputTokens
        outputTokens
        costUsd
        work_status
        work_status_updated_at
        work_status_updated_by
      }
      total
    }
  }
`;

export const GET_AGENT_FOR_ROUTINE = `query SidekickRoutineAgent($id: ID!) { agentById(id: $id) { id name } }`;

/* ---------------------------------------------------------------------------
 * Steps and placeholders
 * ------------------------------------------------------------------------- */

/** The pattern the run substitutes (src/exulu/routines/flow-steps.ts). */
const PLACEHOLDER = /{([^}]+)}/g;

/** The names inside {…} that a run would try to fill, unique, in order. */
export const placeholdersIn = (steps: string[]): string[] => {
  const names: string[] = [];
  for (const text of steps) {
    for (const match of text.matchAll(PLACEHOLDER)) {
      const name = match[1];
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names;
};

/** steps_json as the routine editor writes it: per step a user message, then a placeholder assistant message. */
export const routineSteps = (steps: string[]): unknown[] =>
  steps.flatMap((text) => [
    { id: randomUUID(), role: "user", parts: [{ type: "text", text }] },
    { id: randomUUID(), role: "assistant", metadata: { type: "placeholder" }, parts: [{ type: "text", text: ROUTINE_STEP_PLACEHOLDER }] },
  ]);

const parseJson = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

const textParts = (message: any): string[] =>
  (Array.isArray(message?.parts) ? message.parts : []).filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text);

/**
 * A stored routine's steps as the run sees them (every message that is not a
 * placeholder): each step's text, every text part (where the run substitutes),
 * and whether the steps are plain (user messages with one text part each),
 * the only kind this tool may replace.
 */
const storedSteps = (stepsJson: unknown): { texts: string[]; parts: string[]; plain: boolean } => {
  const list = parseJson(stepsJson);
  const messages = (Array.isArray(list) ? list : []).filter((m: any) => m?.metadata?.type !== "placeholder");
  return {
    texts: messages.map((m) => textParts(m).join("\n")),
    parts: messages.flatMap(textParts),
    plain: messages.every((m: any) => m?.role === "user" && Array.isArray(m.parts) && m.parts.length === 1 && m.parts[0]?.type === "text"),
  };
};

/** Whether a run would accept this value: the e-mail variables may be empty, others may not (flow-steps.ts). */
const provided = (name: string, value: unknown) =>
  EMAIL_RUN_VARIABLES.has(name) ? value !== undefined && value !== null : Boolean(value);

/* ---------------------------------------------------------------------------
 * Shared helpers
 * ------------------------------------------------------------------------- */

const zodMessage = (error: z.ZodError): string => error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const sameId = (a: unknown, b: unknown) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
const routinesScreen = (id: string) => `/workflows/${id}`;
const braces = (names: string[]) => names.map((n) => `{${n}}`).join(", ");
const SIDEKICK_ROUTINE = "This routine runs the Sidekick, which cannot run unattended; nothing was changed.";

type Routine = Record<string, any>;
type RoutineResource = { type: "routine"; id: string; label: string };
const resourceOf = (routine: Routine): RoutineResource => ({ type: "routine", id: String(routine.id), label: String(routine.name ?? routine.id) });

const readRoutine = async (run: Run, user: ActingUser, id: string): Promise<{ routine: Routine } | { output: SidekickOpOutput }> => {
  const read = await run(user, GET_WORKFLOW_TEMPLATE_BY_ID, { id });
  if (read.errors?.length) return { output: fromGraphqlErrors(read.errors) };
  const routine = read.data?.workflow_templateById as Routine | null | undefined;
  if (!routine) return { output: opNoAccess(`You have no access to the routine ${id}, or it does not exist.`) };
  return { routine };
};

const readQueueNames = async (run: Run, user: ActingUser): Promise<{ names: string[] } | { output: SidekickOpOutput }> => {
  const read = await run(user, GET_AVAILABLE_QUEUES, {});
  if (read.errors?.length) return { output: fromGraphqlErrors(read.errors) };
  return { names: (((read.data?.queues as any[]) ?? []) as any[]).map((q) => String(q?.name ?? "")).filter(Boolean) };
};

/** The routine's queue is set and registered on this instance, or the reason it is not. */
const queueProblem = (routine: Routine, names: string[]): string | null => {
  if (!routine.queue) return `Routine "${routine.name}" has no queue, so it cannot run on its own. Set one with sidekick_routine_save first`;
  if (!names.includes(routine.queue)) {
    return `Routine "${routine.name}" uses the queue "${routine.queue}", which is not registered on this instance${names.length ? ` (registered: ${names.join(", ")})` : ""}. Choose another with sidekick_routine_save first`;
  }
  return null;
};

const errorText = (error: unknown): string | undefined => {
  const value = parseJson(error);
  if (value == null || value === "") return undefined;
  if (typeof value === "string") return value.slice(0, TEXT_LIMIT);
  if (typeof value === "object" && typeof (value as { message?: unknown }).message === "string") {
    return (value as { message: string }).message.slice(0, TEXT_LIMIT);
  }
  return JSON.stringify(value).slice(0, TEXT_LIMIT);
};

/** A wait that ends early when the signal aborts. */
const abortableWait = (sleep: (ms: number) => Promise<void>, ms: number, signal?: AbortSignal): Promise<void> => {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  let onAbort: () => void = () => {};
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([sleep(ms), aborted]).finally(() => signal.removeEventListener("abort", onAbort));
};

const AUTO_APPROVE_MEANS =
  "its agent may use every tool without asking on every run, including scheduled and e-mail-triggered runs";

/* ---------------------------------------------------------------------------
 * sidekick_routine_save
 * ------------------------------------------------------------------------- */

const saveSchema = z.object({
  routineId: z.string().trim().min(1).optional().describe("The id of an existing routine to change. Leave out to create a new routine."),
  name: z.string().trim().min(1).describe("The routine's name."),
  description: z.string().optional().describe("The routine's description."),
  agentId: z.string().trim().min(1).describe("The agent that runs the routine's steps."),
  steps: z
    .array(z.string().trim().min(1).max(8000))
    .min(1)
    .max(10)
    .optional()
    .describe(
      "1 to 10 steps, each a message sent to the agent in turn. {name} in a step is a placeholder filled with a value when the routine is run once; a routine with placeholders cannot be scheduled. Required for a new routine. When changing a routine, leave out to keep its steps as they are.",
    ),
  queue: z.string().trim().min(1).optional().describe("The queue the routine runs on. Leave out to use the instance's only routine queue (or, when changing, to keep the current one)."),
  autoApproveTools: z
    .boolean()
    .optional()
    .describe(`true: ${AUTO_APPROVE_MEANS}. false or left out on create: a run pauses at the first tool that asks for approval.`),
}).superRefine((input, ctx) => {
  if (!input.routineId && input.steps === undefined) {
    ctx.addIssue({ code: "custom", path: ["steps"], message: "a new routine (no routineId) needs 1 to 10 steps" });
  }
});

const createSaveTool = (run: Run, timezone: () => string): ExuluTool =>
  new ExuluTool({
    id: "sidekick_routine_save",
    name: "sidekick_routine_save",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    alwaysAskWhen: () => true,
    description: `Create a routine (an agent working through a fixed list of steps, unattended), or change an existing one, as the current user after their approval. A routine needs a queue to run: left out, the instance's only routine queue is used. With routineId only the fields that differ are written; leave out steps to keep them, and the steps are replaced only when their texts differ. Steps that contain attachments or agent messages, more than 10 steps, or a step over 8000 characters are edited on the Routines screen; the other fields of such a routine can still be changed here without steps. autoApproveTools: true means ${AUTO_APPROVE_MEANS}. When the agent, the steps or automatic approval of a routine with a schedule or an enabled e-mail trigger change, the next unattended run uses the change: the result says what is live. The queue of a routine with a schedule cannot be changed here: remove the schedule, change the queue, then set the schedule again.`,
    inputSchema: saveSchema,
    execute: async (params: any): Promise<SidekickOpOutput> => {
      try {
        return await save(run, timezone, params);
      } catch (e) {
        return opError(e instanceof Error ? e.message : String(e));
      }
    },
  });

const save = async (run: Run, timezone: () => string, params: any): Promise<SidekickOpOutput> => {
  const user = params.user as ActingUser;
  if (!user?.id) return opError("Saving a routine requires a signed-in user.");
  if (isSidekickAgentId(typeof params.agentId === "string" ? params.agentId.trim() : params.agentId)) {
    return opError("A routine cannot run the Sidekick; choose another agent. Nothing was changed.");
  }
  const parsed = saveSchema.safeParse({
    routineId: params.routineId,
    name: params.name,
    description: params.description,
    agentId: params.agentId,
    steps: params.steps,
    queue: params.queue,
    autoApproveTools: params.autoApproveTools,
  });
  if (!parsed.success) return opError(zodMessage(parsed.error));
  const input = parsed.data;

  // Every read and check before any write.
  const agentRead = await run(user, GET_AGENT_FOR_ROUTINE, { id: input.agentId });
  if (agentRead.errors?.length) return fromGraphqlErrors(agentRead.errors);
  const agent = agentRead.data?.agentById as Record<string, any> | null | undefined;
  if (!agent) return opNoAccess(`You have no access to the agent ${input.agentId}, or it does not exist. Nothing was changed.`);
  const agentName = String(agent.name ?? input.agentId);

  let stored: Routine | undefined;
  if (input.routineId) {
    const read = await readRoutine(run, user, input.routineId);
    if ("output" in read) return read.output;
    stored = read.routine;
  }

  const queues = await readQueueNames(run, user);
  if ("output" in queues) return queues.output;
  let queue: string | undefined;
  if (input.queue) {
    if (!queues.names.includes(input.queue)) {
      return opError(
        queues.names.length
          ? `The queue "${input.queue}" is not registered on this instance; choose one of: ${queues.names.join(", ")}. Nothing was changed.`
          : `The queue "${input.queue}" is not registered on this instance, and no queue is: routines cannot run on this instance. Nothing was changed.`,
      );
    }
    queue = input.queue;
  } else if (!stored?.queue) {
    // A new routine, or a stored one without a queue: the only queue, or none to choose from.
    if (!queues.names.length) {
      return opError("This instance has no queue for routines, so routines cannot run on this instance. Nothing was changed.");
    }
    if (queues.names.length > 1) {
      return opError(`This instance has several queues; ask the user which one the routine runs on and pass it as queue: ${queues.names.join(", ")}. Nothing was changed.`);
    }
    queue = queues.names[0];
  }

  const description = input.description?.trim();
  /** What the result adds after its first sentence: the placeholders, and what happens at a tool that asks. */
  const notes = (placeholders: string[], autoApprove: boolean): string =>
    [
      placeholders.length
        ? `Its steps use the placeholders ${braces(placeholders)}: running it once needs a value for each, and it cannot be scheduled while they are there.`
        : "",
      autoApprove
        ? `Automatic approval is on: ${AUTO_APPROVE_MEANS}.`
        : "Automatic approval is off: a run pauses at the first tool that asks for approval until someone approves it on the Routines screen.",
    ]
      .filter(Boolean)
      .join(" ");

  if (!stored) {
    const steps = input.steps!; // required on create by the schema
    const variables: Record<string, unknown> = {
      name: input.name,
      ...(description !== undefined ? { description: description || null } : {}),
      rights_mode: "private",
      RBAC: { users: [{ id: String(user.id), rights: "write" }], roles: [] },
      agent: input.agentId,
      steps_json: routineSteps(steps),
      queue,
      ...(input.autoApproveTools !== undefined ? { auto_approve_tools: input.autoApproveTools } : {}),
    };
    const created = await run(user, CREATE_WORKFLOW_TEMPLATE, variables);
    if (created.errors?.length) return fromGraphqlErrors(created.errors);
    const item = (created.data?.workflow_templatesCreateOne as any)?.item;
    if (item?.id == null) return opError("Creating the routine failed: no id was returned.");
    const id = String(item.id);
    const changed = ["name", ...(description ? ["description"] : []), "agent", "steps", "queue", ...(input.autoApproveTools !== undefined ? ["auto_approve_tools"] : [])];
    return {
      type: "sidekick_changed",
      action: "created",
      resource: { type: "routine", id, label: input.name },
      changed,
      result: `Created routine "${input.name}" (id ${id}) with ${plural(steps.length, "step")} for agent "${agentName}", on the queue "${queue}". Only you can see it. It runs only when started: run it once, give it a schedule or switch on its e-mail trigger. ${notes(placeholdersIn(steps), input.autoApproveTools === true)}`,
    };
  }

  const id = String(stored.id);
  const steps = storedSteps(stored.steps_json);
  // The input is trimmed, so the stored texts are compared trimmed too.
  const given = input.steps;
  const stepsDiffer = given !== undefined && (steps.texts.length !== given.length || steps.texts.some((text, i) => text.trim() !== given[i]));
  if (stepsDiffer && !steps.plain) {
    return opError(
      `The steps of routine "${stored.name}" contain attachments or agent messages, which only the Routines screen can edit (${routinesScreen(id)}). Nothing was changed. To change other fields, leave out steps.`,
    );
  }
  const data: Record<string, unknown> = {};
  if (input.name !== stored.name) data.name = input.name;
  if (description !== undefined && (description || null) !== (stored.description || null)) data.description = description || null;
  if (!sameId(input.agentId, stored.agent)) data.agent = input.agentId;
  if (stepsDiffer) data.steps_json = routineSteps(given!);
  if (queue !== undefined && queue !== stored.queue) data.queue = queue;
  if (input.autoApproveTools !== undefined && input.autoApproveTools !== (stored.auto_approve_tools === true)) {
    data.auto_approve_tools = input.autoApproveTools;
  }
  const keyOf: Record<string, string> = { steps_json: "steps" };
  const changed = Object.keys(data).map((key) => keyOf[key] ?? key);
  const resource: RoutineResource = { type: "routine", id, label: input.name };
  if (!changed.length) {
    return { type: "sidekick_changed", action: "updated", resource, changed: [], result: `Routine "${input.name}" already has these values; nothing was changed.` };
  }

  // The schedule lives in the routine's current queue and is found only there:
  // moving a scheduled routine to another queue would leave its scheduler
  // behind, still firing, and out of reach. So a queue change waits until the
  // routine has no schedule.
  let knownSchedule: ScheduleRead | undefined;
  if (data.queue !== undefined && stored.queue) {
    const current = await readSchedule(run, user, id);
    if ("output" in current) {
      return opError(
        `Routine "${stored.name}" would move from the queue "${stored.queue}" to "${data.queue}", but whether it has a schedule could not be checked (${current.output.result}). A scheduled routine cannot change its queue, so nothing was changed.`,
      );
    }
    if (current.schedule) {
      return opError(
        `Routine "${stored.name}" has a schedule ("${current.schedule}"), and its queue cannot change while it has one: the schedule would stay behind in the queue "${stored.queue}", keep running and no longer be reachable. Nothing was changed. To move it: remove the schedule (sidekick_routine_schedule with remove: true), change the queue, then set the schedule again.`,
      );
    }
    knownSchedule = current;
  }
  // What runs unattended with these changes: said in the result, never blocking the save.
  const live = ["agent", "steps_json", "auto_approve_tools"].some((key) => key in data)
    ? await liveNote(run, user, id, timezone(), knownSchedule)
    : "";

  const updated = await run(user, UPDATE_WORKFLOW_TEMPLATE, { id, ...data });
  if (updated.errors?.length) return fromGraphqlErrors(updated.errors);
  const autoApprove = data.auto_approve_tools !== undefined ? data.auto_approve_tools === true : stored.auto_approve_tools === true;
  return {
    type: "sidekick_changed",
    action: "updated",
    resource,
    changed,
    result: `Updated routine "${input.name}" (id ${id}): ${changed.join(", ")}. ${notes(placeholdersIn(given ?? steps.parts), autoApprove)}${live ? ` ${live}` : ""}`,
  };
};

/**
 * What of a routine runs unattended (its schedule, its enabled e-mail
 * trigger), as sentences for a save result. A failed or refused read is said,
 * not raised: the save goes through either way.
 */
const liveNote = async (run: Run, user: ActingUser, id: string, zone: string, known?: ScheduleRead): Promise<string> => {
  const scheduleRead = known ?? (await readSchedule(run, user, id));
  const triggers = await run(user, GET_WORKFLOW_TRIGGERS, { workflow: id });
  const parts: string[] = [];
  if (!("output" in scheduleRead) && scheduleRead.schedule) {
    parts.push(
      `This routine runs on schedule "${scheduleRead.schedule}" (server time, ${zone})${scheduleRead.next ? `, next run ${scheduleRead.next} (UTC)` : ""}: the next scheduled run uses these changes.`,
    );
  }
  if (!triggers.errors?.length) {
    const email = (((triggers.data?.workflowTriggers as any[]) ?? []) as any[]).find((t) => t?.type === "email" && t?.enabled === true);
    if (email) parts.push("Its e-mail trigger is on: the next e-mail starts a run with these changes.");
  }
  if ("output" in scheduleRead || triggers.errors?.length) {
    const reason = "output" in scheduleRead ? scheduleRead.output.result : (triggers.errors![0]?.message ?? "the request failed.");
    parts.push(
      `The Sidekick could not check whether this routine is scheduled or triggered by e-mail (${reason}); look at its Schedule and Triggers on the Routines screen (${routinesScreen(id)}).`,
    );
  }
  return parts.join(" ");
};

/* ---------------------------------------------------------------------------
 * sidekick_routine_schedule
 * ------------------------------------------------------------------------- */

const scheduleSchema = z.object({
  routineId: z.string().trim().min(1).describe("The routine whose schedule is read, set or removed."),
  cron: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Five-field cron (minute hour day-of-month month day-of-week), in the server's timezone, to set or replace the schedule. Leave out cron and remove to read the schedule."),
  remove: z.boolean().optional().describe("true removes the schedule."),
});

/** Whether a call changes the schedule (and so needs approval): a read does not. */
const changesSchedule = (input: unknown): boolean => {
  const i = (input ?? {}) as { cron?: unknown; remove?: unknown };
  return i.cron !== undefined || i.remove === true;
};

type ScheduleOutput = Extract<SidekickOpOutput, { type: "sidekick_schedule" }>;

const createScheduleTool = (run: Run, timezone: () => string): ExuluTool =>
  new ExuluTool({
    id: "sidekick_routine_schedule",
    name: "sidekick_routine_schedule",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    // Approval per call: setting or removing asks, a read does not. With
    // needsApprovalFn the converter ignores alwaysAskWhen and never applies
    // "Allow for this chat", so every change is asked for.
    needsApprovalFn: async (input) => changesSchedule(input),
    alwaysAskWhen: () => true,
    description:
      "Read, set or remove a routine's schedule. Leave out cron and remove to read it (no approval needed). cron sets or replaces it: five fields, in the server's timezone (the result names it); scheduled runs start as the user who approves this, get no variables (so a routine with {placeholders} cannot be scheduled) and need the routine to have a queue. remove: true removes it.",
    inputSchema: scheduleSchema,
    execute: async (params: any): Promise<SidekickOpOutput> => {
      try {
        return await schedule(run, timezone, params);
      } catch (e) {
        return opError(e instanceof Error ? e.message : String(e));
      }
    },
  });

type ScheduleRead = { schedule: string | null; next: string | null } | { output: SidekickOpOutput };

const readSchedule = async (run: Run, user: ActingUser, id: string): Promise<ScheduleRead> => {
  const read = await run(user, GET_WORKFLOW_SCHEDULE, { workflow: id });
  if (read.errors?.length) return { output: fromGraphqlErrors(read.errors) };
  const found = read.data?.workflowSchedule as { schedule?: unknown; next?: unknown } | null | undefined;
  return {
    schedule: typeof found?.schedule === "string" && found.schedule ? found.schedule : null,
    next: found?.next != null && found.next !== "" ? String(found.next) : null,
  };
};

const schedule = async (run: Run, timezone: () => string, params: any): Promise<SidekickOpOutput> => {
  const user = params.user as ActingUser;
  if (!user?.id) return opError("Scheduling a routine requires a signed-in user.");
  const parsed = scheduleSchema.safeParse({ routineId: params.routineId, cron: params.cron, remove: params.remove });
  if (!parsed.success) return opError(zodMessage(parsed.error));
  const input = parsed.data;
  if (input.cron !== undefined && input.remove) return opError("Give either cron (to set the schedule) or remove: true, not both. Nothing was changed.");
  const zone = timezone();
  const serverTime = `server time (${zone})`;

  const read = await readRoutine(run, user, input.routineId);
  if ("output" in read) return read.output;
  const routine = read.routine;
  // Only setting is refused: a schedule found on such a routine must stay readable and removable.
  if (input.cron !== undefined && isSidekickAgentId(routine.agent)) return opError(SIDEKICK_ROUTINE);
  const resource = resourceOf(routine);
  const out = (action: ScheduleOutput["action"], value: string | null, next: string | null, result: string): ScheduleOutput => ({
    type: "sidekick_schedule",
    action,
    resource,
    schedule: value,
    next,
    timezone: zone,
    result,
  });

  if (input.remove) {
    const removed = await run(user, DELETE_WORKFLOW_SCHEDULE, { workflow: resource.id });
    if (removed.errors?.length) return fromGraphqlErrors(removed.errors);
    const status = (removed.data?.deleteWorkflowSchedule as any)?.status;
    return out(
      "removed",
      null,
      null,
      status === "deleted"
        ? `The schedule of routine "${resource.label}" was removed; it no longer runs on its own.`
        : // The frontend's sidekick-op-card.tsx (isNothingRemoved) recognises this exact ending; keep them in step.
          `Routine "${resource.label}" had no schedule; nothing was removed.`,
    );
  }

  if (input.cron === undefined) {
    const current = await readSchedule(run, user, resource.id);
    if ("output" in current) return current.output;
    return out(
      "read",
      current.schedule,
      current.next,
      current.schedule
        ? `Routine "${resource.label}" runs on the schedule "${current.schedule}" in ${serverTime}${current.next ? `; next run ${current.next} (UTC)` : ""}.`
        : `Routine "${resource.label}" has no schedule; it runs only when started.`,
    );
  }

  // Set: everything the resolver and the worker would refuse, refused first.
  const noRole = requireRole(user as any);
  if (noRole) return { ...noRole, result: noRole.result.replace("This cannot run", "No scheduled run could start") };
  const value = input.cron;
  if (!isValidCron(value, { seconds: false })) {
    return opError(
      `"${value}" is not a valid five-field cron (minute hour day-of-month month day-of-week), for example "0 8 * * 1-5" for 8:00 on weekdays. Nothing was changed.`,
    );
  }
  const placeholders = placeholdersIn(storedSteps(routine.steps_json).parts);
  if (placeholders.length) {
    return opError(
      `Routine "${resource.label}" cannot be scheduled: its steps use the placeholders ${braces(placeholders)}, and a scheduled run gets no values for them, so it would fail. Remove them from the steps first (sidekick_routine_save). Nothing was changed.`,
    );
  }
  const queues = await readQueueNames(run, user);
  if ("output" in queues) return queues.output;
  const problem = queueProblem(routine, queues.names);
  if (problem) return opError(`${problem}. Nothing was changed.`);

  const set = await run(user, UPSERT_WORKFLOW_SCHEDULE, { workflow: resource.id, schedule: value });
  if (set.errors?.length) return fromGraphqlErrors(set.errors);
  const who = `as you (${user.email ?? `user ${user.id}`}), the user who approved this`;
  const approvals =
    routine.auto_approve_tools === true
      ? `Automatic approval is on: ${AUTO_APPROVE_MEANS}.`
      : "A run pauses at the first tool that asks for approval until someone approves it on the Routines screen.";
  const after = await readSchedule(run, user, resource.id);
  if ("output" in after) {
    return out(
      "set",
      value,
      null,
      `Routine "${resource.label}" now runs on the schedule "${value}" in ${serverTime}, each run starting ${who}. Reading back the next run time failed (${after.output.result}). ${approvals}`,
    );
  }
  return out(
    "set",
    after.schedule ?? value,
    after.next,
    `Routine "${resource.label}" now runs on the schedule "${after.schedule ?? value}" in ${serverTime}${after.next ? `; next run ${after.next} (UTC)` : ""}. Each run starts ${who}. ${approvals}`,
  );
};

/* ---------------------------------------------------------------------------
 * sidekick_routine_run
 * ------------------------------------------------------------------------- */

const runSchema = z.object({
  routineId: z.string().trim().min(1).describe("The routine to run once."),
  variables: z.record(z.string(), z.string()).optional().describe("A value for each {placeholder} in the routine's steps."),
});

type RunOutput = Extract<SidekickOpOutput, { type: "sidekick_routine_run" }>;
type RunProgress = Extract<SidekickProgress, { type: "sidekick_routine_progress" }>;
type RunRow = { id?: unknown; job_id?: unknown; state?: unknown; session?: unknown; error?: unknown; createdAt?: unknown };

const createRunTool = (run: Run, sleep: (ms: number) => Promise<void>, now: () => number): ExuluTool => {
  async function* runOnce(params: any, started: { label?: string; id?: string }, signal?: AbortSignal): AsyncGenerator<RunProgress | SidekickOpOutput> {
    const callStart = now();
    const user = params.user as ActingUser;
    if (!user?.id) return yield opError("Running a routine requires a signed-in user.");
    const noRole = requireRole(user as any);
    if (noRole) return yield noRole;
    const parsed = runSchema.safeParse({ routineId: params.routineId, variables: params.variables });
    if (!parsed.success) return yield opError(zodMessage(parsed.error));
    const input = parsed.data;

    const read = await readRoutine(run, user, input.routineId);
    if ("output" in read) return yield read.output;
    const routine = read.routine;
    if (isSidekickAgentId(routine.agent)) return yield opError(SIDEKICK_ROUTINE);
    const resource = resourceOf(routine);
    const variables = input.variables ?? {};
    const missing = placeholdersIn(storedSteps(routine.steps_json).parts).filter((name) => !provided(name, variables[name]));
    if (missing.length) {
      return yield opError(
        `Routine "${resource.label}" needs a value for ${braces(missing)} (pass ${missing.length > 1 ? "them" : "it"} in variables). Nothing was started.`,
      );
    }

    const queued = await run(user, RUN_WORKFLOW, { id: resource.id, variables });
    if (queued.errors?.length) return yield fromGraphqlErrors(queued.errors);
    Object.assign(started, { label: resource.label, id: resource.id });
    const job = (queued.data?.runWorkflow as any)?.job;
    const jobId = job != null && job !== "" ? String(job) : undefined;
    const screen = routinesScreen(resource.id);
    const head = `Routine "${resource.label}" (id ${resource.id})`;

    const progress = (state: string): RunProgress => ({ type: "sidekick_routine_progress", routineId: resource.id, state });
    let state = "queued";
    yield progress(state);

    if (!jobId) {
      // Without the job id there is no exact way to tell this run from others started at the same time.
      return yield {
        type: "sidekick_routine_run",
        resource,
        state: "running",
        result: `${head} was started, but it cannot be followed from here (no job id came back). Look at its result on the Routines screen (${screen}).`,
      } satisfies RunOutput;
    }
    // This call's run: the row of the job it queued.
    const ours = (rows: RunRow[]): RunRow | undefined => rows.find((r) => String(r.job_id ?? "") === jobId);
    // Only runs created around this call are listed, so a busy routine cannot push this one off the page. The
    // margin covers a database clock behind this process's clock; the job id keeps the match exact.
    const from = new Date(callStart - RUNS_FROM_MARGIN_MS).toISOString();

    let row: RunRow | undefined;
    let failures = 0;
    const pollStart = now();
    for (;;) {
      if (signal?.aborted) {
        return yield opError(`The Sidekick stopped watching ${head}. The run may still finish: look at its runs on the Routines screen (${screen}).`);
      }
      const read = await run(user, ROUTINE_RUNS, { workflow: resource.id, from, page: 1, limit: RUNS_LIMIT });
      if (read.errors?.length) {
        // A passing hiccup should not end the wait; a refusal or a lasting failure does.
        const message = read.errors[0]?.message ?? "the request failed.";
        failures += 1;
        if (isAccessRefusal(message) || failures >= MAX_POLL_FAILURES) {
          return yield opError(`${head} was started, but following it failed: ${message} The run may still finish: look at its runs on the Routines screen (${screen}) before starting it again.`);
        }
      } else {
        failures = 0;
        row = ours((((read.data?.routineRuns as any)?.items ?? []) as RunRow[]));
        if (row && String(row.state) !== state) {
          state = String(row.state);
          yield progress(state);
        }
        if (row && ["completed", "failed", "cancelled", "waiting_approval"].includes(state)) break;
        const elapsed = now() - pollStart;
        if (!row && elapsed >= ROUTINE_NOT_STARTED_MS) break;
        if (elapsed >= ROUTINE_MAX_WAIT_MS) break;
      }
      await abortableWait(sleep, ROUTINE_POLL_MS, signal);
    }

    const session = row?.session != null && row.session !== "" ? { sessionId: String(row.session) } : {};
    const final = (s: RunOutput["state"], result: string, error?: string): RunOutput => ({
      type: "sidekick_routine_run",
      resource,
      state: s,
      ...session,
      ...(error !== undefined ? { error } : {}),
      result,
    });
    if (!row) {
      return yield final(
        "not_started",
        `${head} was queued, but no worker picked it up within ${ROUTINE_NOT_STARTED_MS / 1000} seconds, so the routine workers are busy or not running on this instance. The run stays queued and may still start: look at its runs on the Routines screen (${screen}) later instead of starting it again.`,
      );
    }
    if (state === "completed") {
      return yield final("completed", `${head} completed. Its run and the agent's answers are on the Routines screen (${screen}).`);
    }
    if (state === "failed" || state === "cancelled") {
      const error = state === "cancelled" ? "The run was cancelled." : (errorText(row.error) ?? "The run failed without an error message.");
      return yield final("failed", `${head} failed: ${error}`, error);
    }
    if (state === "waiting_approval") {
      return yield final(
        "waiting_approval",
        `${head} paused: a tool in the routine asked for approval. Someone with access must approve it on the Routines screen (${screen}) before the run continues. To avoid this, switch on automatic approval for the routine (autoApproveTools: true in sidekick_routine_save); then ${AUTO_APPROVE_MEANS}.`,
      );
    }
    return yield final(
      "running",
      `${head} is still running after ${ROUTINE_MAX_WAIT_MS / 60_000} minutes; it continues in the background. Look at its result on the Routines screen (${screen}).`,
    );
  }

  return new ExuluTool({
    id: "sidekick_routine_run",
    name: "sidekick_routine_run",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    alwaysAskWhen: () => true,
    description: `Run a routine once, now, as the current user after their approval, and wait up to ${ROUTINE_MAX_WAIT_MS / 60_000} minutes for how it went: completed, failed (with the error), waiting for approval (a tool in the routine asked), still running, or not started (no worker picked it up within ${ROUTINE_NOT_STARTED_MS / 1000} seconds). Every {placeholder} in its steps needs a value in variables. This costs the model calls of a full run, and the agent's tools act for real.`,
    inputSchema: runSchema,
    // Never throws: anything unexpected becomes a final sidekick_error, naming
    // the run when it was already queued. The cast: ExuluTool's execute type
    // names only toolProgress/ReadingStatus as interim values.
    execute: async function* (params: any, options?: any): AsyncGenerator<RunProgress | SidekickOpOutput> {
      const started: { label?: string; id?: string } = {};
      try {
        const signal = options?.abortSignal instanceof AbortSignal ? options.abortSignal : undefined;
        yield* runOnce(params, started, signal);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        yield started.id
          ? opError(`Routine "${started.label}" (id ${started.id}) was started, but following it failed: ${message} Look at its runs on the Routines screen (${routinesScreen(started.id)}).`)
          : opError(message);
      }
    } as any,
  });
};

/* ---------------------------------------------------------------------------
 * sidekick_routine_email_trigger
 * ------------------------------------------------------------------------- */

const triggerSchema = z.object({
  routineId: z.string().trim().min(1).describe("The routine whose e-mail trigger is switched."),
  enabled: z.boolean().describe("true: an e-mail to the routine's address starts a run. false: it no longer does."),
  allowedSenders: z
    .array(z.string().trim().min(1))
    .optional()
    .describe(
      "Who may start a run by e-mail: addresses or *@domain. An empty list means anyone who knows the address. Left out, a routine that already has a trigger keeps its current list, and a routine without a trigger starts with an empty list (anyone may send): pass a list when switching it on for the first time, unless the user chose to leave it open.",
    ),
});

const createTriggerTool = (run: Run): ExuluTool =>
  new ExuluTool({
    id: "sidekick_routine_email_trigger",
    name: "sidekick_routine_email_trigger",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    alwaysAskWhen: () => true,
    description:
      "Switch a routine's inbound e-mail trigger on or off, as the current user after their approval; optionally replace who may send (allowedSenders, empty = anyone who knows the address). The first time a routine's trigger is switched on, leaving allowedSenders out means anyone who knows the address may send: pass a list then, unless the user chose to leave it open. Each accepted e-mail starts a run as the user who approved this, with {email_from}, {email_subject} and {email_body} filled in; other placeholders block switching it on. The address is never shown here: the user copies it from the routine's Triggers section on the Routines screen.",
    inputSchema: triggerSchema,
    execute: async (params: any): Promise<SidekickOpOutput> => {
      try {
        return await emailTrigger(run, params);
      } catch (e) {
        return opError(e instanceof Error ? e.message : String(e));
      }
    },
  });

const emailTrigger = async (run: Run, params: any): Promise<SidekickOpOutput> => {
  const user = params.user as ActingUser;
  if (!user?.id) return opError("Changing a routine's e-mail trigger requires a signed-in user.");
  const parsed = triggerSchema.safeParse({ routineId: params.routineId, enabled: params.enabled, allowedSenders: params.allowedSenders });
  if (!parsed.success) return opError(zodMessage(parsed.error));
  const input = parsed.data;

  const read = await readRoutine(run, user, input.routineId);
  if ("output" in read) return read.output;
  const routine = read.routine;
  // Only switching on is refused: switching such a trigger off must stay possible.
  if (input.enabled && isSidekickAgentId(routine.agent)) return opError(SIDEKICK_ROUTINE);
  const resource = resourceOf(routine);

  if (input.enabled) {
    // What an e-mail-triggered run would fail on, refused before switching it on.
    const noRole = requireRole(user as any);
    if (noRole) return { ...noRole, result: noRole.result.replace("This cannot run", "No e-mail-triggered run could start") };
    const blocking = placeholdersIn(storedSteps(routine.steps_json).parts).filter((name) => !EMAIL_RUN_VARIABLES.has(name));
    if (blocking.length) {
      return opError(
        `Routine "${resource.label}" uses the placeholders ${braces(blocking)}, which an e-mail does not fill (it fills only {email_from}, {email_subject} and {email_body}), so every e-mail-triggered run would fail. Remove them from the steps first (sidekick_routine_save). Nothing was changed.`,
      );
    }
    const queues = await readQueueNames(run, user);
    if ("output" in queues) return queues.output;
    const problem = queueProblem(routine, queues.names);
    if (problem) return opError(`${problem}. Nothing was changed.`);
  }

  const triggers = await run(user, GET_WORKFLOW_TRIGGERS, { workflow: resource.id });
  if (triggers.errors?.length) return fromGraphqlErrors(triggers.errors);
  const existing = (((triggers.data?.workflowTriggers as any[]) ?? []) as any[]).find((t) => t?.type === "email");
  if (!existing && !input.enabled) {
    // Switching off what does not exist: creating a disabled trigger would mint an address nobody asked for.
    return {
      type: "sidekick_changed",
      action: "updated",
      resource,
      changed: [],
      result: `Routine "${resource.label}" has no e-mail trigger, so e-mails cannot start it; nothing was changed.${input.allowedSenders !== undefined ? " The senders were not saved: they are set when the trigger is switched on." : ""}`,
    };
  }
  const storedConfig = existing ? parseJson(existing.config) : undefined;
  const base = storedConfig && typeof storedConfig === "object" && !Array.isArray(storedConfig) ? (storedConfig as Record<string, unknown>) : DEFAULT_EMAIL_TRIGGER_CONFIG;
  const config = input.allowedSenders !== undefined ? { ...base, allowed_senders: input.allowedSenders } : { ...base };

  const saved = await run(user, UPSERT_WORKFLOW_EMAIL_TRIGGER, { workflow: resource.id, enabled: input.enabled, config });
  if (saved.errors?.length) return fromGraphqlErrors(saved.errors);
  const trigger = saved.data?.upsertWorkflowEmailTrigger as Record<string, unknown> | null | undefined;
  if (!trigger) return opError("Saving the e-mail trigger failed: nothing was returned.");

  // Who may send, from what the server stored (it validates the config).
  const savedConfig = parseJson(trigger.config) as Record<string, unknown> | null;
  const list = Array.isArray(savedConfig?.allowed_senders) ? savedConfig!.allowed_senders : config.allowed_senders;
  const senders = (Array.isArray(list) ? list : []).map(String).filter((s) => s.trim());
  const who = senders.length ? `only these senders: ${senders.join(", ")}` : "anyone who knows the address";
  const on = trigger.enabled === true;
  const address = "The address is copied from the Triggers section of the routine on the Routines screen";
  const result = on
    ? `The e-mail trigger of routine "${resource.label}" is on: an e-mail to its address from ${who} starts a run as you (${user.email ?? `user ${user.id}`}), the user who approved this. ${address} (${routinesScreen(resource.id)}).${routine.auto_approve_tools === true ? ` Automatic approval is on: ${AUTO_APPROVE_MEANS}.` : " A run pauses at the first tool that asks for approval until someone approves it on the Routines screen."}`
    : `The e-mail trigger of routine "${resource.label}" is off: e-mails to its address no longer start runs. When it is switched on again, ${who} may send. ${address} (${routinesScreen(resource.id)}).`;
  return { type: "sidekick_changed", action: existing ? "updated" : "created", resource, changed: ["email_trigger"], result };
};

/* ---------------------------------------------------------------------------
 * The four tools
 * ------------------------------------------------------------------------- */

export const createSidekickRoutineTools = (deps: Deps = {}): ExuluTool[] => {
  const runner = deps.run ?? runGraphqlAs;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  // The resolver sets the cron pattern without a timezone, so it runs in the server's local time.
  const timezone = deps.timezone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  // runGraphqlAs awaits a database client and can reject; a rejection becomes
  // an error like any other.
  const run: Run = async (...args) => {
    try {
      return await runner(...args);
    } catch (e) {
      return { errors: [{ message: e instanceof Error ? e.message : String(e) }] };
    }
  };
  return [createSaveTool(run, timezone), createScheduleTool(run, timezone), createRunTool(run, sleep, now), createTriggerTool(run)];
};
