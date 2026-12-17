import { InvalidToolInputError, NoSuchToolError } from "ai";
import { createToolCallErrorTolerance, isRecoverableToolCallError, withEvalCaseSession } from "./eval-case-session";

const createFakeDb = (opts: { failDelete?: boolean } = {}) => {
  const inserted: any[] = [];
  const deleted: { table: string; where: any }[] = [];
  const db = {
    from(table: string) {
      return {
        insert(row: any) {
          inserted.push({ table, row });
          return { returning: async () => [{ id: "eval-session-1" }] };
        },
        where(criteria: any) {
          return {
            delete: async () => {
              if (opts.failDelete) throw new Error("db down");
              deleted.push({ table, where: criteria });
              return 1;
            },
          };
        },
      };
    },
  };
  return { db, inserted, deleted };
};

const opts = {
  agentId: "agent-1",
  userId: 7,
  evalRunId: "run-1",
  testCaseId: "case-1",
  title: "Test run: Price question",
};

describe("withEvalCaseSession", () => {
  it("creates a private session that chat history hides, and hands its id to the run", async () => {
    const { db, inserted } = createFakeDb();
    const seen: string[] = [];
    const result = await withEvalCaseSession(db, opts, async (sessionId) => {
      seen.push(sessionId);
      return "answer";
    });

    expect(result).toBe("answer");
    expect(seen).toEqual(["eval-session-1"]);
    expect(inserted).toHaveLength(1);
    expect(inserted[0].table).toBe("agent_sessions");
    expect(inserted[0].row).toEqual({
      agent: "agent-1",
      user: 7,
      created_by: 7,
      title: "Test run: Price question",
      rights_mode: "private",
      // Not null, so the chat history (run = null) does not list it.
      run: "run-1",
      metadata: { eval_run_id: "run-1", test_case_id: "case-1" },
    });
    // Not a routine run session: no job_result_id.
    expect(inserted[0].row.metadata.job_result_id).toBeUndefined();
  });

  it("removes the messages, the session and the sandbox afterwards", async () => {
    const { db, deleted } = createFakeDb();
    const disposed: string[] = [];
    await withEvalCaseSession(db, opts, async () => "x", async (id) => {
      disposed.push(id);
    });
    expect(deleted).toEqual([
      { table: "agent_messages", where: { session: "eval-session-1" } },
      { table: "agent_sessions", where: { id: "eval-session-1" } },
    ]);
    expect(disposed).toEqual(["eval-session-1"]);
  });

  it("cleans up when the run throws, and rethrows the run's error", async () => {
    const { db, deleted } = createFakeDb();
    const disposed: string[] = [];
    await expect(
      withEvalCaseSession(
        db,
        opts,
        async () => {
          throw new Error("model failed");
        },
        async (id) => {
          disposed.push(id);
        },
      ),
    ).rejects.toThrow("model failed");
    expect(deleted.map((d) => d.table)).toEqual(["agent_messages", "agent_sessions"]);
    expect(disposed).toEqual(["eval-session-1"]);
  });

  it("a failed cleanup does not replace the run's result", async () => {
    const { db } = createFakeDb({ failDelete: true });
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const result = await withEvalCaseSession(db, opts, async () => "answer", async () => {
      throw new Error("rm failed");
    });
    expect(result).toBe("answer");
    errorSpy.mockRestore();
  });
});

describe("isRecoverableToolCallError", () => {
  it("is true for a call to a tool that does not exist", () => {
    expect(
      isRecoverableToolCallError(new NoSuchToolError({ toolName: "readFile", availableTools: ["a"] })),
    ).toBe(true);
  });

  it("is true for a tool call with invalid input", () => {
    expect(
      isRecoverableToolCallError(
        new InvalidToolInputError({ toolName: "Context_Search", toolInput: "{}", cause: new Error("bad") }),
      ),
    ).toBe(true);
  });

  it("is false for anything else", () => {
    expect(isRecoverableToolCallError(new Error("429 rate limited"))).toBe(false);
    expect(isRecoverableToolCallError("boom")).toBe(false);
    expect(isRecoverableToolCallError(undefined)).toBe(false);
  });
});

describe("createToolCallErrorTolerance", () => {
  it("accepts the SDK's second report of the same call, which is only its message text", () => {
    const tolerate = createToolCallErrorTolerance();
    const error = new NoSuchToolError({ toolName: "get_weather", availableTools: ["a"] });
    expect(tolerate(error)).toBe(true);
    expect(tolerate(error.message)).toBe(true);
    expect(tolerate(new Error(error.message))).toBe(true);
  });

  it("does not accept a text it has not seen as a recoverable call", () => {
    const tolerate = createToolCallErrorTolerance();
    expect(tolerate("429 rate limited")).toBe(false);
    tolerate(new NoSuchToolError({ toolName: "get_weather", availableTools: ["a"] }));
    expect(tolerate("429 rate limited")).toBe(false);
    expect(tolerate(new Error("provider down"))).toBe(false);
  });

  it("keeps no memory between steps", () => {
    const error = new NoSuchToolError({ toolName: "get_weather", availableTools: ["a"] });
    createToolCallErrorTolerance()(error);
    expect(createToolCallErrorTolerance()(error.message)).toBe(false);
  });
});
