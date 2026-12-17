/**
 * sidekick_eval_set_save: creates an eval set with its test cases, or changes
 * an existing one, as the acting user and after their approval. It sends the
 * documents the evals screens send, so the role permission `evals: write`
 * (enforced by the mutations themselves) decides what is allowed.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { ExuluTool } from "@SRC/exulu/tool";
import { runGraphqlAs } from "@SRC/graphql/in-process";

import { fromGraphqlErrors, opError, opNoAccess, type SidekickOpOutput } from "./op-output";

type Run = typeof runGraphqlAs;
type ActingUser = Parameters<Run>[0];

/* ---------------------------------------------------------------------------
 * GraphQL documents, copied with their field lists from the frontend's
 * queries/queries.ts (CreateEvalSet, UpdateEvalSet, GetEvalSetById,
 * CreateTestCase, UpdateTestCase, GetTestCases).
 * ------------------------------------------------------------------------- */

const TEST_CASE_FIELDS = `
  id
  name
  description
  inputs
  expected_output
  expected_tools
  expected_knowledge_sources
  expected_agent_tools
  eval_set_id
  createdAt
  updatedAt
`;

const EVAL_SET_FIELDS = `
  id
  name
  description
  createdAt
  updatedAt
`;

export const GET_TEST_CASES = `
  query GetTestCases(
    $page: Int!
    $limit: Int!
    $filters: [FilterTest_case]
  ) {
    test_casesPagination(page: $page, limit: $limit, filters: $filters) {
      pageInfo {
        pageCount
        itemCount
        currentPage
        hasPreviousPage
        hasNextPage
      }
      items {
        ${TEST_CASE_FIELDS}
      }
    }
  }
`;

export const CREATE_TEST_CASE = `
  mutation CreateTestCase($data: test_caseInput!) {
    test_casesCreateOne(input: $data) {
      item {
        ${TEST_CASE_FIELDS}
      }
    }
  }
`;

export const UPDATE_TEST_CASE = `
  mutation UpdateTestCase($id: ID!, $data: test_caseInput!) {
    test_casesUpdateOneById(id: $id, input: $data) {
      item {
        ${TEST_CASE_FIELDS}
      }
    }
  }
`;

export const GET_EVAL_SET_BY_ID = `
  query GetEvalSetById($id: ID!) {
    eval_setById(id: $id) {
      ${EVAL_SET_FIELDS}
    }
  }
`;

export const CREATE_EVAL_SET = `
  mutation CreateEvalSet($data: eval_setInput!) {
    eval_setsCreateOne(input: $data) {
      item {
        ${EVAL_SET_FIELDS}
      }
    }
  }
`;

export const UPDATE_EVAL_SET = `
  mutation UpdateEvalSet($id: ID!, $data: eval_setInput!) {
    eval_setsUpdateOneById(id: $id, input: $data) {
      item {
        ${EVAL_SET_FIELDS}
      }
    }
  }
`;

/** The generated pagination resolvers refuse a larger limit. */
const CASES_LIMIT = 10000;

/** The case editor's placeholder text (frontend messages/en.json, evals placeholderMessage). */
const PLACEHOLDER_TEXT = "💬 Placeholder, generated agent response will be added here when the test case is run…";

/**
 * A case's `inputs` as the case editor (evals/cases/components/test-case-modal.tsx)
 * writes one turn: the user's message, then a placeholder assistant message
 * that is dropped before the case runs.
 */
export const caseInputs = (question: string): unknown[] => [
  { id: `msg-${randomUUID()}`, role: "user", parts: [{ type: "text", text: question }] },
  {
    id: `msg-${randomUUID()}`,
    role: "assistant",
    metadata: { type: "placeholder" },
    parts: [{ type: "text", text: PLACEHOLDER_TEXT }],
  },
];

/**
 * The question of a stored single-turn case (one user message with one text
 * part, plus at most the editor's placeholder), or undefined for any other
 * conversation: several turns, a file part, a real assistant turn.
 */
const questionOf = (inputs: unknown): string | undefined => {
  let list = inputs;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(list)) return undefined;
  const users = list.filter((m: any) => m?.role === "user");
  const others = list.filter((m: any) => m?.role !== "user" && m?.metadata?.type !== "placeholder");
  if (users.length !== 1 || others.length) return undefined;
  const parts = Array.isArray(users[0]?.parts) ? users[0].parts : [];
  return parts.length === 1 && parts[0]?.type === "text" ? String(parts[0].text) : undefined;
};

const text = (label: string, max?: number) => {
  const base = z.string().trim().min(1, `${label} must not be empty`);
  return max ? base.max(max) : base;
};

const inputSchema = z.object({
  evalSetId: z.string().min(1).optional().describe("The id of an existing eval set to change. Leave out to create a new set."),
  name: text("name").describe("The eval set's name."),
  description: z.string().optional().describe("The eval set's description."),
  cases: z
    .array(
      z.object({
        id: z.string().min(1).optional().describe("The id of an existing case in this set, to change it. Leave out to add a case."),
        name: text("name").describe("A short name for the case."),
        question: text("question", 8000)
          .optional()
          .describe(
            "The message sent to the agent. Required for a new case. For an existing case, leave it out to keep its conversation; giving it replaces the conversation only when the case is a single question, and is refused for a case with several turns or attachments (edit those on the Evals screen).",
          ),
        expected: text("expected", 8000).describe("What a good answer says; the judge compares the agent's answer with this."),
        description: z.string().optional(),
      })
      .superRefine((c, ctx) => {
        if (!c.id && c.question === undefined) {
          ctx.addIssue({ code: "custom", path: ["question"], message: `case "${c.name}" is new (no id), so it needs a question` });
        }
      }),
    )
    .min(1)
    .max(20)
    .describe(
      "1 to 20 test cases. A case with an id changes that case: only the fields given and different are written, and its conversation only when a question is given and the case is a single question.",
    ),
});

type Input = z.infer<typeof inputSchema>;
type CaseInput = Input["cases"][number];

const zodMessage = (error: z.ZodError): string =>
  error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "" and null are the same empty description. */
const sameText = (a: unknown, b: unknown) => (a ?? "") === (b ?? "");

const newCaseData = (c: CaseInput, evalSetId: string) => ({
  name: c.name,
  description: c.description?.trim() || null,
  inputs: caseInputs(c.question!),
  expected_output: c.expected,
  // What the case editor sends for a case whose expectations were not touched.
  expected_tools: null,
  expected_knowledge_sources: null,
  expected_agent_tools: null,
  eval_set_id: evalSetId,
});

/** Only the fields that differ from the stored case; the expected_* lists are left as they are. */
const caseChanges = (c: CaseInput, stored: Record<string, any>): Record<string, unknown> => {
  const data: Record<string, unknown> = {};
  if (c.name !== stored.name) data.name = c.name;
  if (c.description !== undefined && !sameText(c.description.trim() || null, stored.description)) data.description = c.description.trim() || null;
  // Only for a single-turn case; any other conversation is refused before writing.
  if (c.question !== undefined && questionOf(stored.inputs) !== c.question) data.inputs = caseInputs(c.question);
  if (c.expected !== stored.expected_output) data.expected_output = c.expected;
  return data;
};

const readSetAndCases = async (
  run: Run,
  user: ActingUser,
  id: string,
  needCases: boolean,
): Promise<{ set: Record<string, any>; cases: Map<string, Record<string, any>> } | { output: SidekickOpOutput }> => {
  const read = await run(user, GET_EVAL_SET_BY_ID, { id });
  if (read.errors?.length) return { output: fromGraphqlErrors(read.errors) };
  const set = read.data?.eval_setById as Record<string, any> | null | undefined;
  if (!set) return { output: opNoAccess(`You have no access to the eval set ${id}, or it does not exist.`) };
  const cases = new Map<string, Record<string, any>>();
  if (needCases) {
    const list = await run(user, GET_TEST_CASES, { page: 1, limit: CASES_LIMIT, filters: [{ eval_set_id: { eq: id } }] });
    if (list.errors?.length) return { output: fromGraphqlErrors(list.errors) };
    // Keyed lower-cased, like the duplicate check: ids are uuids, compared case-insensitively.
    for (const item of ((list.data?.test_casesPagination as any)?.items ?? []) as any[]) cases.set(String(item.id).toLowerCase(), item);
  }
  return { set, cases };
};

export const createSidekickEvalSetTool = (deps: { run?: Run } = {}): ExuluTool => {
  const runner = deps.run ?? runGraphqlAs;
  // runGraphqlAs awaits a database client and can reject; a rejection becomes
  // an error like any other, so a partial save is still reported as one.
  const run: Run = async (...args) => {
    try {
      return await runner(...args);
    } catch (e) {
      return { errors: [{ message: e instanceof Error ? e.message : String(e) }] };
    }
  };

  return new ExuluTool({
    id: "sidekick_eval_set_save",
    name: "sidekick_eval_set_save",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    alwaysAskWhen: () => true,
    description:
      "Create an eval set with test cases, or change an existing set, as the current user after their approval. Each case is one question to the agent and the answer expected. With evalSetId, the set's name and description change only where they differ, cases with an id are changed (only the fields that differ) and cases without one are added; no case is deleted. Leave out question on an existing case to keep its conversation; a question replaces it only for a single-question case, and is refused for a case with several turns or attachments, which can only be edited on the Evals screen.",
    inputSchema,
    execute: async (params: any): Promise<SidekickOpOutput> => {
      const { user } = params;
      if (!user?.id) return opError("Saving an eval set requires a signed-in user.");
      const parsed = inputSchema.safeParse({
        evalSetId: params.evalSetId,
        name: params.name,
        description: params.description,
        cases: params.cases,
      });
      if (!parsed.success) return opError(zodMessage(parsed.error));
      const { evalSetId, name, description, cases } = parsed.data;
      if (!evalSetId) {
        // A new set has no cases yet, so an id can only be a mistake.
        const withId = cases.filter((c) => c.id);
        if (withId.length) {
          return opError(
            `${withId.map((c) => `Case "${c.name}" (${c.id})`).join(", ")} ${withId.length > 1 ? "have ids" : "has an id"}, but no evalSetId was given, so a new set would be created and it has no cases yet. Nothing was changed. Leave out the case id to add the case to the new set, or give the evalSetId of the set it belongs to.`,
          );
        }
      }
      const seen = new Set<string>();
      for (const c of cases) {
        if (!c.id) continue;
        const key = c.id.toLowerCase();
        if (seen.has(key)) return opError(`Case ${c.id} appears more than once. Nothing was changed; send each case once.`);
        seen.add(key);
      }

      let setId: string;
      let action: "created" | "updated";
      let stored = new Map<string, Record<string, any>>();
      const changed = new Set<string>();
      /** Whether anything was written yet; after that a failure is partial. */
      let wrote = false;

      if (evalSetId) {
        const read = await readSetAndCases(run, user, evalSetId, cases.some((c) => c.id));
        if ("output" in read) return read.output;
        stored = read.cases;
        // Every id must belong to this set before anything is written.
        const foreign = cases.filter((c) => c.id && !stored.has(c.id.toLowerCase())).map((c) => c.id);
        if (foreign.length) {
          return opError(
            `Not a case of eval set ${evalSetId}: ${foreign.join(", ")}. Nothing was changed; leave out the id to add a new case.`,
          );
        }
        const multiTurn = cases.filter((c) => c.id && c.question !== undefined && questionOf(stored.get(c.id.toLowerCase())!.inputs) === undefined);
        if (multiTurn.length) {
          return opError(
            `Case${multiTurn.length > 1 ? "s" : ""} ${multiTurn.map((c) => `"${c.name}" (${c.id})`).join(", ")} ${multiTurn.length > 1 ? "have" : "has"} several turns or attachments; such a conversation can only be edited on the Evals screen. Nothing was changed. Retry without question for ${multiTurn.length > 1 ? "these cases" : "this case"} to change the name, description or expected answer.`,
          );
        }
        setId = evalSetId;
        action = "updated";
        const data: Record<string, unknown> = {};
        if (name !== read.set.name) data.name = name;
        if (description !== undefined && !sameText(description || null, read.set.description)) data.description = description || null;
        if (Object.keys(data).length) {
          const outcome = await run(user, UPDATE_EVAL_SET, { id: setId, data });
          if (outcome.errors?.length) return fromGraphqlErrors(outcome.errors);
          Object.keys(data).forEach((key) => changed.add(key));
          wrote = true;
        }
      } else {
        const created = await run(user, CREATE_EVAL_SET, { data: { name, description: description || null } });
        if (created.errors?.length) return fromGraphqlErrors(created.errors);
        const item = (created.data?.eval_setsCreateOne as any)?.item;
        setId = item?.id != null ? String(item.id) : "";
        if (!setId) return opError("Creating the eval set failed: no id was returned.");
        action = "created";
        changed.add("name");
        if (description) changed.add("description");
        wrote = true;
      }

      let createdCases = 0;
      let updatedCases = 0;
      for (const c of cases) {
        const outcome = c.id
          ? await (async () => {
              const storedCase = stored.get(c.id!.toLowerCase())!;
              const data = caseChanges(c, storedCase);
              if (!Object.keys(data).length) return null;
              return run(user, UPDATE_TEST_CASE, { id: String(storedCase.id), data });
            })()
          : await run(user, CREATE_TEST_CASE, { data: newCaseData(c, setId) });
        if (outcome?.errors?.length) {
          if (!wrote) return fromGraphqlErrors(outcome.errors);
          const verb = action === "created" ? "was created" : "was changed";
          return opError(
            `Eval set "${name}" ${verb} (id ${setId}), but saving case "${c.name}" failed: ${outcome.errors[0]?.message ?? "the write failed."} Before the failure ${plural(createdCases, "case")} ${createdCases === 1 ? "was" : "were"} created and ${updatedCases} updated; the cases after it were not saved.`,
          );
        }
        if (!outcome) continue;
        wrote = true;
        if (c.id) updatedCases += 1;
        else createdCases += 1;
      }
      if (createdCases || updatedCases) changed.add("cases");

      const resource = { type: "eval_set" as const, id: setId, label: name };
      const list = ["name", "description", "cases"].filter((key) => changed.has(key));
      if (action === "updated" && !list.length) {
        return { type: "sidekick_changed", action, resource, changed: [], result: `Eval set "${name}" already has these values; nothing was changed.` };
      }
      const counts = `${plural(createdCases, "case")} created, ${updatedCases} updated`;
      return {
        type: "sidekick_changed",
        action,
        resource,
        changed: list,
        result:
          action === "created"
            ? `Created eval set "${name}" (id ${setId}): ${counts}.`
            : `Updated eval set "${name}" (id ${setId}): ${list.join(", ")}; ${counts}.`,
      };
    },
  });
};
