/**
 * sidekick_eval_run: runs an eval set's test cases against an agent, as the
 * acting user and after their approval, and waits for the results. It sends
 * the documents the evals screens send (create run, run eval, read results),
 * yields a `sidekick_eval_progress` whenever a case changes state so the chat
 * shows the cases ticking off, and ends with one `sidekick_eval_results`.
 *
 * The converter (convert-exulu-tools-to-ai-sdk-tools.ts) forwards every
 * yielded value as a preliminary output and the AI SDK takes the LAST one as
 * the result, so the results value is always yielded last and nothing is
 * yielded after it.
 */
import { z } from "zod";

import { ExuluTool } from "@SRC/exulu/tool";
import { runGraphqlAs } from "@SRC/graphql/in-process";

import { isSidekickAgentId } from "./access";
import { GET_TEST_CASES } from "./eval-set-tool";
import { fromGraphqlErrors, opError, opNoAccess, requireRole, type SidekickOpOutput, type SidekickProgress } from "./op-output";

type Run = typeof runGraphqlAs;
type ActingUser = Parameters<Run>[0];

/** How often the results are read. */
export const POLL_MS = 3000;
/** Without a single result row after this long, the workers are taken as not picking the run up. */
export const NOT_STARTED_MS = 60_000;
/** The run's per-case timeout, and the per-case share of the wait. */
export const CASE_TIMEOUT_S = 300;
/** The longest the tool waits, however many cases. */
export const MAX_WAIT_MS = 15 * 60_000;

const DEFAULT_PASS_THRESHOLD = 70;
/** The generated pagination resolvers refuse a larger limit. */
const CASES_LIMIT = 10000;
const RESULTS_LIMIT = 500;
const TEXT_LIMIT = 1500;

/**
 * The judge prompt the run is created with when none is given. The judge
 * (src/templates/evals) replaces the first `{actual_output}`, then the first
 * `{expected_output}`: the expected answer comes first so a placeholder inside
 * the agent's answer can never be taken for the real one.
 */
export const DEFAULT_JUDGE_PROMPT = `You are grading an AI assistant's answer against the answer a reviewer expected for the same question.

Expected answer:
<expected>
{expected_output}
</expected>

Actual answer:
<actual>
{actual_output}
</actual>

Judge substance, not form. Wording, tone, formatting, length and the order of points do not matter. Compare the actual answer with the expected answer on:
1. Facts: the facts the expected answer gives (names, numbers, dates, steps, conditions) are in the actual answer and are correct.
2. Required elements: everything the expected answer requires is there, for example a step, a warning, a link, a question back to the user, or a refusal.
3. What must not appear: anything the expected answer says should not be said or done is not in the actual answer.

Scoring:
- 0 to 30: the actual answer contradicts the expected answer, gives a wrong figure or fact, invents facts that the expected answer does not support, includes something that must not appear, or misses the main point.
- 31 to 69: partly right. The main point is correct, but a required element is missing or there is a minor error.
- 70 to 100: everything the expected answer requires is there and nothing contradicts it. Extra detail that is correct and relevant does not lower the score.

Return only the score, a whole number from 0 to 100.`;

/* ---------------------------------------------------------------------------
 * GraphQL documents, copied with their field lists from the frontend's
 * queries/queries.ts (GetEvals, CreateEvalRun, GetEvalRunById, RunEval,
 * GetJobResults); GetTestCases comes from eval-set-tool.ts.
 * ------------------------------------------------------------------------- */

const EVAL_FIELDS = `
  id
  name
  description
  config {
    name
    description
  }
  llm
`;

const EVAL_RUN_FIELDS = `
  id
  name
  eval_set_id
  agent_id
  eval_functions
  config
  scoring_method
  pass_threshold
  test_case_ids
  createdAt
  updatedAt
  rights_mode
  RBAC {
    type
    users {
      id
      rights
    }
    roles {
      id
      rights
    }
  }
`;

export const GET_EVALS = `
  query GetEvals {
    evals {
      items {
        ${EVAL_FIELDS}
      }
    }
  }
`;

export const GET_EVAL_RUN_BY_ID = `
  query GetEvalRunById($id: ID!) {
    eval_runById(id: $id) {
      ${EVAL_RUN_FIELDS}
    }
  }
`;

export const CREATE_EVAL_RUN = `
  mutation CreateEvalRun($data: eval_runInput!) {
    eval_runsCreateOne(input: $data) {
      item {
        ${EVAL_RUN_FIELDS}
      }
    }
  }
`;

export const RUN_EVAL = `
  mutation RunEval($id: ID!, $test_case_ids: [ID!]) {
    runEval(id: $id, test_case_ids: $test_case_ids) {
      jobs
      count
    }
  }
`;

export const GET_JOB_RESULTS = `
  query GetJobResults(
    $page: Int!
    $limit: Int!
    $filters: [FilterJob_result]
    $sort: SortBy = {
      field: "createdAt",
      direction: DESC
    }
  ) {
    job_resultsPagination(
      page: $page
      limit: $limit
      sort: $sort
      filters: $filters
    ) {
      items {
        job_id
        state
        error
        label
        result
        metadata
        createdAt
        updatedAt
        id
      }
      pageInfo {
        pageCount
        itemCount
        currentPage
        hasPreviousPage
        hasNextPage
      }
    }
  }
`;

/* ---------------------------------------------------------------------------
 * Result rows → case states
 * ------------------------------------------------------------------------- */

/**
 * A `job_results` row of an eval_run job (ee/workers.ts). The worker writes
 * label `eval-run-<runId>-<caseId>` with `state: "active"` when it picks the
 * case up; on success the row becomes `completed` with the numeric score in
 * `result` and `{ messages, function_results, tokens, duration }` in
 * `metadata`; on failure `failed` with a serialized error in `error`. A rerun
 * of the same run updates the same row and sets the new job id, but does not
 * touch `updatedAt`.
 */
export type JobResultRow = {
  id?: string | null;
  job_id?: string | null;
  state?: string | null;
  error?: unknown;
  label?: string | null;
  result?: unknown;
  metadata?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
};

type CaseStateName = "waiting" | "running" | "passed" | "failed" | "error";
export type EvalCaseState = { id: string; name: string; state: CaseStateName; score?: number; error?: string };
type EvalResults = Extract<SidekickOpOutput, { type: "sidekick_eval_results" }>;
type EvalProgress = Extract<SidekickProgress, { type: "sidekick_eval_progress" }>;

const FINISHED = new Set<CaseStateName>(["passed", "failed", "error"]);

const parseJson = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

const timeOf = (value: unknown): number => {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    if (/^\d+$/.test(value)) return Number(value);
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
};

/** The row of a case: its id is the label's last segment (ids are uuids, so this is exact). */
const rowOf = (rows: JobResultRow[], caseId: string): JobResultRow | undefined => {
  let found: JobResultRow | undefined;
  for (const r of rows) {
    if (typeof r.label !== "string" || !r.label.endsWith(`-${caseId}`)) continue;
    if (!found || timeOf(r.updatedAt) > timeOf(found.updatedAt)) found = r;
  }
  return found;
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

export const caseStates = (
  rows: JobResultRow[],
  cases: Array<{ id: string; name: string }>,
  passThreshold: number,
): EvalCaseState[] =>
  cases.map(({ id, name }): EvalCaseState => {
    const row = rowOf(rows, id);
    if (!row) return { id, name, state: "waiting" };
    if (row.state === "completed") {
      const score = Number(parseJson(row.result));
      if (row.result == null || !Number.isFinite(score)) return { id, name, state: "error", error: "The case finished without a score." };
      return { id, name, state: score >= passThreshold ? "passed" : "failed", score };
    }
    if (row.state === "failed") return { id, name, state: "error", error: errorText(row.error) ?? "The case failed." };
    if (row.state === "cancelled") return { id, name, state: "error", error: "The case was cancelled." };
    return { id, name, state: "running" };
  });

const textOf = (message: any): string =>
  (Array.isArray(message?.parts) ? message.parts : [])
    .filter((p: any) => p?.type === "text" && typeof p.text === "string")
    .map((p: any) => p.text)
    .join("\n")
    .trim();

/** The agent's last assistant text in a completed row's metadata, cut to 1500 characters. */
export const answerFromMetadata = (metadata: unknown): string | undefined => {
  const value = parseJson(metadata) as { messages?: unknown } | null;
  const messages = value && typeof value === "object" ? parseJson(value.messages) : undefined;
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== "assistant" || messages[i]?.metadata?.type === "placeholder") continue;
    const text = textOf(messages[i]);
    if (text) return text.slice(0, TEXT_LIMIT);
  }
  return undefined;
};

/** What the case asks: the text of its user messages (several turns are joined). */
const questionOf = (inputs: unknown): string => {
  const list = parseJson(inputs);
  if (!Array.isArray(list)) return "";
  return list
    .filter((m: any) => m?.role === "user")
    .map(textOf)
    .filter(Boolean)
    .join("\n\n")
    .slice(0, TEXT_LIMIT);
};

/* ---------------------------------------------------------------------------
 * The tool
 * ------------------------------------------------------------------------- */

const inputSchema = z.object({
  evalSetId: z.string().trim().min(1).describe("The eval set whose cases are run."),
  agentId: z.string().trim().min(1).describe("The agent the cases are run against."),
  evalRunId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "An existing eval run of this set and agent to run again, keeping its pass mark and judge prompt. Leave out to create a new run.",
    ),
  caseIds: z.array(z.string().trim().min(1)).optional().describe("Only these cases of the set. Leave out or empty for all cases."),
  passThreshold: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe(`The score from 0 to 100 a case needs to pass. Default ${DEFAULT_PASS_THRESHOLD}. Only for a new run.`),
  judgePrompt: z
    .string()
    .trim()
    .min(1)
    .optional()
    .refine((p) => p === undefined || (p.includes("{actual_output}") && p.includes("{expected_output}")), {
      message: "must contain {actual_output} and {expected_output}",
    })
    .describe(
      "The judge's prompt, with {expected_output} and {actual_output} where the two answers go, asking for a score from 0 to 100. Leave out for the default, which compares substance. Only for a new run.",
    ),
  name: z.string().trim().min(1).optional().describe("The new run's name. Default \"Sidekick run <date>\"."),
});

const zodMessage = (error: z.ZodError): string =>
  error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const sameId = (a: unknown, b: unknown) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
const evalsScreen = (setId: string) => `/evals/${setId}`;

/** What is known once a run exists, so a failure after that can name it. */
type Started = { runId?: string; label?: string; setId?: string; queued?: boolean };

const afterStart = (s: Started, message: string) =>
  opError(
    s.queued
      ? `Eval run "${s.label}" (id ${s.runId}) of eval set ${s.setId} was started, but following its results failed: ${message} The cases may still finish: look at the results on the Evals screen (${evalsScreen(s.setId!)}) before starting it again.`
      : `Eval run "${s.label}" (id ${s.runId}) was created for eval set ${s.setId}, but starting it failed: ${message} Start it from the Evals screen (${evalsScreen(s.setId!)}), or call this tool again with evalRunId ${s.runId}.`,
  );

const summary = (out: Omit<EvalResults, "result">, setId: string, waitedMs: number): string => {
  const head = `Eval run "${out.resource.label}" (id ${out.resource.id}) of eval set ${setId}: ${out.passed} of ${out.total} passed, ${out.failed} failed, ${out.errored} errored (pass mark ${out.passThreshold}).`;
  if (out.stoppedEarly === "not_started") {
    return `${head} No case was picked up within ${NOT_STARTED_MS / 1000} seconds, so the eval workers are busy or not running on this instance. The run stays queued and may still finish: look at its results on the Evals screen (${evalsScreen(setId)}) later instead of starting it again.`;
  }
  if (out.stoppedEarly === "time_limit") {
    const open = out.cases.filter((c) => !FINISHED.has(c.state)).map((c) => `"${c.name}"`);
    return `${head} Stopped waiting after ${Math.round(waitedMs / 60_000)} minutes with ${plural(out.open, "case")} still open: ${open.join(", ")}. The run may still finish: look at its results on the Evals screen (${evalsScreen(setId)}).`;
  }
  if (out.failed || out.errored) {
    return `${head} Compare each failed case's answer with its expected answer to see what to change; an errored case did not get a score (see its error).`;
  }
  return head;
};

export const createSidekickEvalRunTool = (
  deps: { run?: Run; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): ExuluTool => {
  const runner = deps.run ?? runGraphqlAs;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  // runGraphqlAs awaits a database client and can reject; a rejection becomes
  // an error like any other.
  const run: Run = async (...args) => {
    try {
      return await runner(...args);
    } catch (e) {
      return { errors: [{ message: e instanceof Error ? e.message : String(e) }] };
    }
  };

  async function* evalRun(params: any, started: Started): AsyncGenerator<EvalProgress | SidekickOpOutput> {
    const callStart = now();
    const user = params.user as ActingUser;
    if (!user?.id) return yield opError("Running evals requires a signed-in user.");
    if (isSidekickAgentId(typeof params.agentId === "string" ? params.agentId.trim() : params.agentId)) {
      return yield opError("The Sidekick cannot be evaluated; choose another agent. Nothing was started.");
    }
    const parsed = inputSchema.safeParse({
      evalSetId: params.evalSetId,
      agentId: params.agentId,
      evalRunId: params.evalRunId,
      caseIds: params.caseIds,
      passThreshold: params.passThreshold,
      judgePrompt: params.judgePrompt,
      name: params.name,
    });
    if (!parsed.success) return yield opError(zodMessage(parsed.error));
    const input = parsed.data;
    const noRole = requireRole(user as any);
    if (noRole) return yield noRole;
    const setId = input.evalSetId;

    // The set's cases, narrowed to the ones asked for.
    const list = await run(user, GET_TEST_CASES, { page: 1, limit: CASES_LIMIT, filters: [{ eval_set_id: { eq: setId } }] });
    if (list.errors?.length) return yield fromGraphqlErrors(list.errors);
    const setCases = (((list.data?.test_casesPagination as any)?.items ?? []) as any[]).map((c) => ({ ...c, id: String(c.id) }));
    if (!setCases.length) {
      return yield opError(`Eval set ${setId} has no test cases, or you cannot read it. Add cases first; nothing was started.`);
    }
    let cases = setCases;
    if (input.caseIds?.length) {
      const unknown = input.caseIds.filter((id) => !setCases.some((c) => sameId(c.id, id)));
      if (unknown.length) return yield opError(`Not a case of eval set ${setId}: ${unknown.join(", ")}. Nothing was started.`);
      cases = setCases.filter((c) => input.caseIds!.some((id) => sameId(c.id, id)));
    }

    const evals = await run(user, GET_EVALS, {});
    if (evals.errors?.length) return yield fromGraphqlErrors(evals.errors);
    const judge = (((evals.data?.evals as any)?.items ?? []) as any[]).find((e) => e?.id === "llm_as_judge");
    if (!judge) {
      return yield opError(
        "Evals cannot run: this instance has no queue workers for evals (the LLM-as-judge function needs Redis). Nothing was created.",
      );
    }

    let runId: string;
    let label: string;
    let passThreshold: number;
    let created = false;
    if (input.evalRunId) {
      const read = await run(user, GET_EVAL_RUN_BY_ID, { id: input.evalRunId });
      if (read.errors?.length) return yield fromGraphqlErrors(read.errors);
      const stored = read.data?.eval_runById as Record<string, any> | null | undefined;
      if (!stored) return yield opNoAccess(`You have no access to the eval run ${input.evalRunId}, or it does not exist.`);
      if (!sameId(stored.eval_set_id, setId)) {
        return yield opError(`Eval run ${input.evalRunId} belongs to eval set ${stored.eval_set_id}, not ${setId}. Nothing was started.`);
      }
      if (!sameId(stored.agent_id, input.agentId)) {
        return yield opError(
          `Eval run ${input.evalRunId} runs agent ${stored.agent_id}, not ${input.agentId}. Nothing was started; leave out evalRunId to create a run for this agent.`,
        );
      }
      const runCaseIds = ((parseJson(stored.test_case_ids) as unknown[]) ?? []).map(String);
      const outside = cases.filter((c) => !runCaseIds.some((id) => sameId(id, c.id)));
      if (input.caseIds?.length && outside.length) {
        return yield opError(
          `Not part of eval run ${input.evalRunId}: ${outside.map((c) => c.id).join(", ")}. Nothing was started; leave out evalRunId to create a run with these cases.`,
        );
      }
      cases = cases.filter((c) => runCaseIds.some((id) => sameId(id, c.id)));
      if (!cases.length) return yield opError(`Eval run ${input.evalRunId} has no cases of eval set ${setId}. Nothing was started.`);
      runId = String(stored.id);
      label = String(stored.name ?? runId);
      const storedThreshold = Number(stored.pass_threshold);
      passThreshold = Number.isFinite(storedThreshold) ? storedThreshold : (input.passThreshold ?? DEFAULT_PASS_THRESHOLD);
    } else {
      passThreshold = input.passThreshold ?? DEFAULT_PASS_THRESHOLD;
      const name = input.name ?? `Sidekick run ${new Date(callStart).toISOString()}`;
      const outcome = await run(user, CREATE_EVAL_RUN, {
        data: {
          name,
          eval_set_id: setId,
          agent_id: input.agentId,
          test_case_ids: cases.map((c) => c.id),
          eval_functions: [{ id: "llm_as_judge", name: "LLM as Judge", config: { prompt: input.judgePrompt ?? DEFAULT_JUDGE_PROMPT } }],
          scoring_method: "AVERAGE",
          pass_threshold: passThreshold,
          timeout_in_seconds: CASE_TIMEOUT_S,
          rights_mode: "private",
          RBAC: { users: [{ id: String(user.id), rights: "write" }], roles: [] },
        },
      });
      if (outcome.errors?.length) return yield fromGraphqlErrors(outcome.errors);
      const item = (outcome.data?.eval_runsCreateOne as any)?.item;
      if (item?.id == null) return yield opError("Creating the eval run failed: no id was returned.");
      runId = String(item.id);
      label = String(item.name ?? name);
      created = true;
    }
    Object.assign(started, { runId, label, setId });

    const caseIds = cases.map((c) => c.id);
    const startOutcome = await run(user, RUN_EVAL, { id: runId, test_case_ids: caseIds });
    if (startOutcome.errors?.length) {
      return yield created ? afterStart(started, startOutcome.errors[0]?.message ?? "the request failed.") : fromGraphqlErrors(startOutcome.errors);
    }
    started.queued = true;
    const jobs = new Set((((startOutcome.data?.runEval as any)?.jobs ?? []) as unknown[]).map(String));

    // A rerun finds the rows of earlier runs: the worker reuses a case's row and
    // sets the new job id on it, without touching updatedAt. A row counts when it
    // carries a job this call queued, or was written after this call began.
    const ours = (r: JobResultRow) => !input.evalRunId || jobs.has(String(r.job_id)) || timeOf(r.updatedAt) >= callStart;

    const named = cases.map((c) => ({ id: c.id, name: String(c.name ?? c.id) }));
    const progress = (states: EvalCaseState[]): EvalProgress => ({
      type: "sidekick_eval_progress",
      evalRunId: runId,
      evalSetId: setId,
      total: states.length,
      done: states.filter((s) => FINISHED.has(s.state)).length,
      cases: states.map(({ id, name, state, score }) => ({ id, name, state, ...(score !== undefined ? { score } : {}) })),
    });
    const keyOf = (states: EvalCaseState[]) => states.map((s) => `${s.id}:${s.state}:${s.score ?? ""}`).join("|");

    let rows: JobResultRow[] = [];
    let states = caseStates(rows, named, passThreshold);
    yield progress(states);
    let key = keyOf(states);

    const limitMs = Math.min(cases.length * CASE_TIMEOUT_S * 1000, MAX_WAIT_MS);
    const pollStart = now();
    let stoppedEarly: EvalResults["stoppedEarly"];
    for (;;) {
      const read = await run(user, GET_JOB_RESULTS, {
        page: 1,
        limit: RESULTS_LIMIT,
        filters: [{ label: { contains: `eval-run-${runId}` } }],
      });
      if (read.errors?.length) return yield afterStart(started, read.errors[0]?.message ?? "the request failed.");
      rows = (((read.data?.job_resultsPagination as any)?.items ?? []) as JobResultRow[]).filter(ours);
      states = caseStates(rows, named, passThreshold);
      if (keyOf(states) !== key) {
        key = keyOf(states);
        yield progress(states);
      }
      if (states.every((s) => FINISHED.has(s.state))) break;
      const elapsed = now() - pollStart;
      if (elapsed >= NOT_STARTED_MS && states.every((s) => s.state === "waiting")) {
        stoppedEarly = "not_started";
        break;
      }
      if (elapsed >= limitMs) {
        stoppedEarly = "time_limit";
        break;
      }
      await sleep(POLL_MS);
    }

    const byId = new Map(cases.map((c) => [c.id, c]));
    const body: Omit<EvalResults, "result"> = {
      type: "sidekick_eval_results",
      resource: { type: "eval_run", id: runId, label, evalSetId: setId },
      passThreshold,
      total: states.length,
      passed: states.filter((s) => s.state === "passed").length,
      failed: states.filter((s) => s.state === "failed").length,
      errored: states.filter((s) => s.state === "error").length,
      open: states.filter((s) => !FINISHED.has(s.state)).length,
      ...(stoppedEarly ? { stoppedEarly } : {}),
      cases: states.map((s) => {
        const stored = byId.get(s.id);
        const row = rowOf(rows, s.id);
        const answer = row?.state === "completed" ? answerFromMetadata(row.metadata) : undefined;
        return {
          ...s,
          question: questionOf(stored?.inputs),
          expected: String(stored?.expected_output ?? "").slice(0, TEXT_LIMIT),
          ...(answer !== undefined ? { answer } : {}),
        };
      }),
    };
    yield { ...body, result: summary(body, setId, now() - pollStart) };
  }

  return new ExuluTool({
    id: "sidekick_eval_run",
    name: "sidekick_eval_run",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    alwaysAskWhen: () => true,
    description: `Run an eval set's test cases against an agent, as the current user after their approval, and wait for the results. Each case sends its question to the agent (the agent's tools run without asking) and an LLM judge using the agent's own model scores the answer against the expected answer from 0 to 100; a case passes at or above the pass mark. This costs model calls for every case. Creates a new eval run unless evalRunId names an existing run of this set and agent to run again. Waits up to ${CASE_TIMEOUT_S / 60} minutes per case and at most ${MAX_WAIT_MS / 60_000} minutes; if no case starts within ${NOT_STARTED_MS / 1000} seconds or the wait runs out it stops and says so, and the run may still finish on the Evals screen.`,
    inputSchema,
    // Never throws: anything unexpected becomes a final sidekick_error, naming
    // the run when it was already created. The cast: ExuluTool's execute type
    // names only toolProgress/ReadingStatus as interim values, and a progress
    // object without `result` does not fit its all-optional result type.
    execute: async function* (params: any): AsyncGenerator<EvalProgress | SidekickOpOutput> {
      const started: Started = {};
      try {
        yield* evalRun(params, started);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        yield started.runId ? afterStart(started, message) : opError(message);
      }
    } as any,
  });
};
