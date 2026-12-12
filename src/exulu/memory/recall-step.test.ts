import { buildFollowUpBlock, MAX_FOLLOW_UP_RECALLS, memoryRecallStep, toolCallQuery } from "./recall-step";

const mem = (id: string) => ({
  id, contextId: "mem", title: "Title " + id, information: "Info " + id, rights_mode: "public",
  createdBy: null, createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "", source: "follow_up",
}) as any;
const step = (...inputs: unknown[]) => ({ toolCalls: inputs.map((input) => ({ toolName: "search", input })) });
const m1 = { role: "user", content: "question" };
const m2 = { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "search", input: {} }] };

describe("memoryRecallStep", () => {
  it("does nothing at all when recall is off", async () => {
    const guard = memoryRecallStep({ followUp: undefined });
    expect(await guard({ stepNumber: 1, steps: [step({ q: "lift family 57" })] })).toBeUndefined();
  });

  it("does not search before the first step or after a step without tool calls", async () => {
    const followUp = jest.fn(async () => []);
    const guard = memoryRecallStep({ followUp });
    expect(await guard({ stepNumber: 0, steps: [] })).toBeUndefined();
    expect(await guard({ stepNumber: 1, steps: [{ toolCalls: [] }] })).toBeUndefined();
    expect(followUp).not.toHaveBeenCalled();
  });

  it("searches with what the agent asked its tools and appends new memories as a trailing user message", async () => {
    const followUp = jest.fn(async () => [mem("m2")]);
    const guard = memoryRecallStep({ followUp });
    const r = await guard({ stepNumber: 1, messages: [m1, m2], steps: [step({ userQuery: "seal kit lift family 57", relevantKeywords: ["family 57", "seal kit"] })] });
    expect(followUp).toHaveBeenCalledWith("seal kit lift family 57");
    expect(r).not.toHaveProperty("system");
    expect(Object.keys(r!)).toEqual(["messages"]);
    const out = r!.messages as any[];
    expect(out).toHaveLength(3);
    expect(out[0]).toBe(m1);
    expect(out[1]).toBe(m2);
    expect(out[2]).toEqual({ role: "user", content: buildFollowUpBlock([mem("m2")]) });
    expect(out[2].content).toContain('item_id: "m2"');
  });

  it("leaves the step untouched when the search finds nothing new", async () => {
    const guard = memoryRecallStep({ followUp: jest.fn(async () => []) });
    expect(await guard({ stepNumber: 1, steps: [step({ q: "lift family 57" })] })).toBeUndefined();
  });

  it("keeps the found memories on every later step: earlier messages by reference, note last, same text", async () => {
    const followUp = jest.fn().mockResolvedValueOnce([mem("m2")]).mockResolvedValueOnce([mem("m3")]);
    const guard = memoryRecallStep({ followUp });
    const s1 = step({ q: "lift family 57" });
    const r1 = await guard({ stepNumber: 1, messages: [m1, m2], steps: [s1] });
    // A step that only answered: nothing new to ask, the earlier find stays.
    const tool = { role: "tool", content: [] };
    const grown = [m1, m2, tool];
    const r2 = await guard({ stepNumber: 2, messages: grown, steps: [s1, { toolCalls: [] }] });
    expect(followUp).toHaveBeenCalledTimes(1);
    const out2 = r2!.messages as any[];
    expect(out2).toHaveLength(4);
    grown.forEach((m, i) => expect(out2[i]).toBe(m));
    // Same memories, same text as on the previous step.
    expect(out2[3]).toEqual((r1!.messages as any[])[2]);
    const r3 = await guard({ stepNumber: 3, messages: [...grown, { role: "assistant", content: "x" }], steps: [s1, { toolCalls: [] }, step({ q: "piston ring family 57" })] });
    expect(followUp).toHaveBeenCalledTimes(2);
    const last = (r3!.messages as any[]).at(-1);
    expect(last.role).toBe("user");
    expect(last.content).toContain('item_id: "m2"');
    expect(last.content).toContain('item_id: "m3"');
    expect(r3).not.toHaveProperty("system");
  });

  it("returns undefined when no memory was found, however many steps pass", async () => {
    const guard = memoryRecallStep({ followUp: jest.fn(async () => []) });
    expect(await guard({ stepNumber: 2, messages: [m1], steps: [step({ q: "lift family 57" }), { toolCalls: [] }] })).toBeUndefined();
  });

  it("does not repeat a search for the same tool arguments", async () => {
    const followUp = jest.fn(async () => []);
    const guard = memoryRecallStep({ followUp });
    await guard({ stepNumber: 2, steps: [step({ q: "Lift Family 57" }), step({ q: "lift family 57" })] });
    expect(followUp).toHaveBeenCalledTimes(1);
  });

  it("stops after the per-answer budget", async () => {
    const followUp = jest.fn(async () => []);
    const guard = memoryRecallStep({ followUp });
    const steps = Array.from({ length: MAX_FOLLOW_UP_RECALLS + 3 }, (_, i) => step({ q: "question number " + i }));
    await guard({ stepNumber: steps.length, steps });
    expect(followUp).toHaveBeenCalledTimes(MAX_FOLLOW_UP_RECALLS);
  });
});

describe("toolCallQuery", () => {
  it("joins the short text arguments of all calls, each word once", () => {
    expect(toolCallQuery([
      { input: { userQuery: "Seal kit T 57", relevantKeywords: ["T-57", "seal kit"], importantKeyword: "T-57" } },
      { input: { articleNumber: "103910" } },
    ])).toBe("Seal kit T 57 T-57 103910");
  });

  it("leaves out long or multi-line text, file paths, ids and non-text values", () => {
    expect(toolCallQuery([{ input: {
      command: "cat << 'EOF' > a.py\nprint(1)\nEOF", path: "skills/offer/SKILL.md", file: "report.docx",
      id: "9042d7ff-f009-4dd9-af28-f138750d93bf", limit: 5, flag: true, long: "x".repeat(300), name: "family 57",
    } }])).toBe("family 57");
  });

  it("is empty without tool calls or usable arguments", () => {
    expect(toolCallQuery(undefined)).toBe("");
    expect(toolCallQuery([{ input: undefined }, { input: { n: 1 } }])).toBe("");
  });
});

describe("buildFollowUpBlock", () => {
  it("lists each memory with its citation object", () => {
    expect(buildFollowUpBlock([mem("m2")])).toContain('- {item_name: "Title m2", item_id: "m2", context: "mem"} Info m2');
  });
});

describe("memoryRecallStep with the final answer guard", () => {
  it("the note survives the final-step rewrite and the answer instruction stays last", async () => {
    const { composePrepareSteps } = await import("../context-guard");
    const { finalAnswerGuard } = await import("../resolve-max-steps");
    const composed = composePrepareSteps(memoryRecallStep({ followUp: async () => [mem("m2")] }), finalAnswerGuard(2));
    const r = await composed({ stepNumber: 1, messages: [m1, m2], steps: [step({ q: "lift family 57" })] });
    const out = r!.messages as any[];
    expect(r!.toolChoice).toBe("none");
    expect(out.at(-1).content).toMatch(/last step for this turn/);
    expect(out.at(-2).content).toBe(buildFollowUpBlock([mem("m2")]));
    expect(out[0]).toBe(m1);
  });
});
