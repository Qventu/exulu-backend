import { parse, validate } from "graphql";

import { createSDL } from "@SRC/graphql/schemas/index";
import { evalSetsSchema, rolesSchema, testCasesSchema } from "@EE/schemas";
import { addCoreFields, coreSchemas } from "@SRC/postgres/core-schema";

import {
  caseInputs,
  createSidekickEvalSetTool,
  CREATE_EVAL_SET,
  CREATE_TEST_CASE,
  GET_EVAL_SET_BY_ID,
  GET_TEST_CASES,
  UPDATE_EVAL_SET,
  UPDATE_TEST_CASE,
} from "./eval-set-tool";
import { fromGraphqlErrors, opError, requireRole, type SidekickOpOutput } from "./op-output";

const user = { id: 7, email: "a@example.com", role: { id: "r1", name: "builder" } };

type Call = { source: string; variables?: Record<string, any> };

/** A stub `run` that answers by root field and records every call. */
const stubRun = (handlers: {
  setRead?: () => unknown;
  setCreate?: () => unknown;
  setUpdate?: () => unknown;
  cases?: () => unknown;
  caseCreate?: (n: number) => unknown;
  caseUpdate?: (n: number) => unknown;
}) => {
  const calls: Call[] = [];
  let created = 0;
  let updated = 0;
  const run = jest.fn(async (_user: unknown, source: string, variables?: Record<string, any>) => {
    calls.push({ source, variables });
    if (source.includes("eval_setsCreateOne"))
      return (handlers.setCreate?.() ?? { data: { eval_setsCreateOne: { item: { id: "set1", name: variables?.data?.name } } } }) as any;
    if (source.includes("eval_setsUpdateOneById"))
      return (handlers.setUpdate?.() ?? { data: { eval_setsUpdateOneById: { item: { id: variables?.id } } } }) as any;
    if (source.includes("eval_setById")) return (handlers.setRead?.() ?? { data: { eval_setById: null } }) as any;
    if (source.includes("test_casesPagination"))
      return (handlers.cases?.() ?? { data: { test_casesPagination: { items: [] } } }) as any;
    if (source.includes("test_casesCreateOne")) {
      created += 1;
      return (handlers.caseCreate?.(created) ?? { data: { test_casesCreateOne: { item: { id: `c${created}` } } } }) as any;
    }
    if (source.includes("test_casesUpdateOneById")) {
      updated += 1;
      return (handlers.caseUpdate?.(updated) ?? { data: { test_casesUpdateOneById: { item: { id: variables?.id } } } }) as any;
    }
    return { data: null } as any;
  });
  const mutations = () => calls.filter((c) => c.source.trimStart().startsWith("mutation"));
  return { run, calls, mutations };
};

const exec = (tool: any, params: Record<string, unknown>, actingUser: unknown = user) =>
  tool.tool.execute({ user: actingUser, ...params }, {}) as Promise<SidekickOpOutput>;

const twoCases = [
  { name: "Greeting", question: "Hi", expected: "A friendly hello" },
  { name: "Hours", question: "When are you open?", expected: "Weekdays 9 to 5" },
];

const existingSet = () => ({ data: { eval_setById: { id: "set1", name: "Support", description: "Old" } } });
const existingCases = () => ({
  data: {
    test_casesPagination: {
      items: [
        {
          id: "c1",
          name: "Greeting",
          description: null,
          inputs: caseInputs("Hi"),
          expected_output: "A friendly hello",
          eval_set_id: "set1",
        },
      ],
    },
  },
});

describe("caseInputs", () => {
  it("is the editor's shape: a user message and a placeholder assistant message", () => {
    const inputs = caseInputs("Hi") as any[];
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toEqual({ id: expect.stringMatching(/^msg-/), role: "user", parts: [{ type: "text", text: "Hi" }] });
    expect(inputs[1]).toMatchObject({ id: expect.stringMatching(/^msg-/), role: "assistant", metadata: { type: "placeholder" } });
    expect(inputs[1].parts).toEqual([{ type: "text", text: expect.any(String) }]);
    expect(inputs[0].id).not.toBe(inputs[1].id);
  });
});

describe("sidekick_eval_set_save", () => {
  it("needs approval and always asks", () => {
    const tool = createSidekickEvalSetTool();
    expect(tool.id).toBe("sidekick_eval_set_save");
    expect(tool.category).toBe("sidekick");
    expect(tool.needsApproval).toBe(true);
    expect(tool.alwaysAskWhen?.({})).toBe(true);
  });

  it("creates the set, then one case per entry in that set", async () => {
    const stub = stubRun({});
    const out = await exec(createSidekickEvalSetTool({ run: stub.run }), { name: "Support", cases: twoCases });
    const mutations = stub.mutations();
    expect(mutations.map((m) => m.source.includes("eval_setsCreateOne") ? "set" : "case")).toEqual(["set", "case", "case"]);
    expect(mutations[0]?.variables).toEqual({ data: { name: "Support", description: null } });
    const first = mutations[1]?.variables?.data;
    expect(first).toEqual({
      name: "Greeting",
      description: null,
      inputs: expect.any(Array),
      expected_output: "A friendly hello",
      expected_tools: null,
      expected_knowledge_sources: null,
      expected_agent_tools: null,
      eval_set_id: "set1",
    });
    expect(first.inputs[0].parts).toEqual([{ type: "text", text: "Hi" }]);
    expect(mutations[2]?.variables?.data.eval_set_id).toBe("set1");
    expect(out).toEqual({
      type: "sidekick_changed",
      action: "created",
      resource: { type: "eval_set", id: "set1", label: "Support" },
      changed: ["name", "cases"],
      result: expect.stringContaining("2 cases created"),
    });
  });

  it("a failing second case names the set and how many were saved", async () => {
    const stub = stubRun({ caseCreate: (n) => (n === 2 ? { data: null, errors: [{ message: "Validation failed" }] } : undefined) });
    const out = await exec(createSidekickEvalSetTool({ run: stub.run }), { name: "Support", cases: twoCases });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("set1");
    expect(out.result).toContain("1 of 2");
    expect(out.result).toContain("Validation failed");
  });

  it("an access refusal on the create gives sidekick_no_access", async () => {
    const stub = stubRun({
      setCreate: () => ({ data: null, errors: [{ message: "Access control error: no role found for current user or no access to entity type." }] }),
    });
    const out = await exec(createSidekickEvalSetTool({ run: stub.run }), { name: "Support", cases: twoCases });
    expect(out.type).toBe("sidekick_no_access");
    expect(stub.mutations()).toHaveLength(1);
  });

  it("requires a signed-in user", async () => {
    const stub = stubRun({});
    const out = await exec(createSidekickEvalSetTool({ run: stub.run }), { name: "Support", cases: twoCases }, null);
    expect(out.type).toBe("sidekick_error");
    expect(stub.run).not.toHaveBeenCalled();
  });

  it("the schema refuses 21 cases and the tool sends nothing", async () => {
    const tool = createSidekickEvalSetTool();
    const cases = Array.from({ length: 21 }, (_, i) => ({ name: `c${i}`, question: "q", expected: "e" }));
    expect((tool.inputSchema as any).safeParse({ name: "Support", cases }).success).toBe(false);
    expect((tool.inputSchema as any).safeParse({ name: "Support", cases: cases.slice(0, 20) }).success).toBe(true);
    expect((tool.inputSchema as any).safeParse({ name: "Support", cases: [] }).success).toBe(false);
    expect((tool.inputSchema as any).safeParse({ name: "Support", cases: [{ name: "c", question: "x".repeat(8001), expected: "e" }] }).success).toBe(false);
    const stub = stubRun({});
    const out = await exec(createSidekickEvalSetTool({ run: stub.run }), { name: "Support", cases });
    expect(out.type).toBe("sidekick_error");
    expect(stub.run).not.toHaveBeenCalled();
  });

  describe("update", () => {
    it("a set the user cannot read gives sidekick_no_access and no mutation", async () => {
      const stub = stubRun({});
      const out = await exec(createSidekickEvalSetTool({ run: stub.run }), { evalSetId: "set1", name: "Support", cases: twoCases });
      expect(out.type).toBe("sidekick_no_access");
      expect(stub.mutations()).toHaveLength(0);
    });

    it("a case id that is not in the set gives sidekick_error naming it, and no mutation", async () => {
      const stub = stubRun({ setRead: existingSet, cases: existingCases });
      const out = await exec(createSidekickEvalSetTool({ run: stub.run }), {
        evalSetId: "set1",
        name: "Renamed",
        cases: [{ id: "other", name: "x", question: "q", expected: "e" }],
      });
      expect(out.type).toBe("sidekick_error");
      expect(out.result).toContain("other");
      expect(stub.mutations()).toHaveLength(0);
    });

    it("reads the cases of this set only", async () => {
      const stub = stubRun({ setRead: existingSet, cases: existingCases });
      await exec(createSidekickEvalSetTool({ run: stub.run }), {
        evalSetId: "set1",
        name: "Support",
        cases: [{ id: "c1", name: "Greeting", question: "Hi", expected: "A friendly hello" }],
      });
      const read = stub.calls.find((c) => c.source.includes("test_casesPagination"));
      expect(read?.variables?.filters).toEqual([{ eval_set_id: { eq: "set1" } }]);
    });

    it("changes only what differs", async () => {
      const stub = stubRun({ setRead: existingSet, cases: existingCases });
      const out = await exec(createSidekickEvalSetTool({ run: stub.run }), {
        evalSetId: "set1",
        name: "Support",
        description: "New",
        cases: [
          { id: "c1", name: "Greeting", question: "Hi", expected: "A warm hello" },
          { name: "Hours", question: "When are you open?", expected: "Weekdays 9 to 5" },
        ],
      });
      const mutations = stub.mutations();
      expect(mutations).toHaveLength(3);
      expect(mutations[0]?.source).toContain("eval_setsUpdateOneById");
      expect(mutations[0]?.variables).toEqual({ id: "set1", data: { description: "New" } });
      expect(mutations[1]?.source).toContain("test_casesUpdateOneById");
      expect(mutations[1]?.variables).toEqual({ id: "c1", data: { expected_output: "A warm hello" } });
      expect(mutations[2]?.source).toContain("test_casesCreateOne");
      expect(mutations[2]?.variables?.data.eval_set_id).toBe("set1");
      expect(out).toEqual({
        type: "sidekick_changed",
        action: "updated",
        resource: { type: "eval_set", id: "set1", label: "Support" },
        changed: ["description", "cases"],
        result: expect.stringMatching(/1 case created.*1 updated/),
      });
    });

    it("a changed question replaces the case's conversation", async () => {
      const stub = stubRun({ setRead: existingSet, cases: existingCases });
      await exec(createSidekickEvalSetTool({ run: stub.run }), {
        evalSetId: "set1",
        name: "Support",
        cases: [{ id: "c1", name: "Greeting", question: "Hello there", expected: "A friendly hello" }],
      });
      const [mutation] = stub.mutations();
      expect(Object.keys(mutation?.variables?.data ?? {})).toEqual(["inputs"]);
      expect(mutation?.variables?.data.inputs[0].parts).toEqual([{ type: "text", text: "Hello there" }]);
    });

    it("identical values send no mutation and report nothing changed", async () => {
      const stub = stubRun({ setRead: existingSet, cases: existingCases });
      const out = await exec(createSidekickEvalSetTool({ run: stub.run }), {
        evalSetId: "set1",
        name: "Support",
        cases: [{ id: "c1", name: "Greeting", question: "Hi", expected: "A friendly hello" }],
      });
      expect(stub.mutations()).toHaveLength(0);
      expect(out).toMatchObject({ type: "sidekick_changed", action: "updated", changed: [] });
    });

    it("an access refusal on the first write gives sidekick_no_access", async () => {
      const stub = stubRun({
        setRead: existingSet,
        cases: existingCases,
        setUpdate: () => ({ data: null, errors: [{ message: "Access control error: no role found for current user or no access to entity type." }] }),
      });
      const out = await exec(createSidekickEvalSetTool({ run: stub.run }), { evalSetId: "set1", name: "Renamed", cases: twoCases });
      expect(out.type).toBe("sidekick_no_access");
    });
  });
});

describe("op-output helpers", () => {
  it("opError is a sidekick_error", () => {
    expect(opError("x")).toEqual({ type: "sidekick_error", result: "x" });
  });

  it("fromGraphqlErrors maps an access refusal to sidekick_no_access and anything else to sidekick_error", () => {
    expect(fromGraphqlErrors([{ message: "Insufficient role permissions to edit this record" }])).toEqual({
      type: "sidekick_no_access",
      result: "Insufficient role permissions to edit this record",
    });
    expect(fromGraphqlErrors([{ message: "Validation failed" }, { message: "second" }])).toEqual({ type: "sidekick_error", result: "Validation failed" });
    expect(fromGraphqlErrors([]).type).toBe("sidekick_error");
  });

  it("requireRole refuses a user without a role id", () => {
    expect(requireRole(user as any)).toBeNull();
    const out = requireRole({ id: 1, email: "x" } as any);
    expect(out?.type).toBe("sidekick_error");
    expect(out?.result).toContain("your account has no role");
  });
});

describe("documents", () => {
  const core = coreSchemas.get();
  const quiet = jest.spyOn(console, "log").mockImplementation(() => {});
  const schema = createSDL(
    // The tables the playbook test builds from (the schema needs them), plus
    // the two eval tables, taken directly as coreSchemas lists them only with a licence.
    [
      core.usersSchema(),
      core.skillsSchema(),
      addCoreFields(rolesSchema),
      core.agentsSchema(),
      core.variablesSchema(),
      core.transcriptionJobsSchema(),
      addCoreFields(evalSetsSchema),
      addCoreFields(testCasesSchema),
    ],
    [],
    [],
    {} as any,
    [],
  );
  quiet.mockRestore();

  it("the schema check catches a field that does not exist", () => {
    expect(validate(schema, parse("{ eval_setById(id: \"x\") { id no_such_field } }")).length).toBeGreaterThan(0);
  });

  it.each([
    ["CreateEvalSet", CREATE_EVAL_SET],
    ["UpdateEvalSet", UPDATE_EVAL_SET],
    ["GetEvalSetById", GET_EVAL_SET_BY_ID],
    ["CreateTestCase", CREATE_TEST_CASE],
    ["UpdateTestCase", UPDATE_TEST_CASE],
    ["GetTestCases", GET_TEST_CASES],
  ])("%s is valid against the generated schema", (_name, source) => {
    expect(validate(schema, parse(source)).map((e) => e.message)).toEqual([]);
  });
});
