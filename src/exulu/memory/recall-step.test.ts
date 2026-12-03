import { buildFollowUpBlock, MAX_FOLLOW_UP_RECALLS, memoryRecallStep, toolCallQuery } from "./recall-step";

const mem = (id: string) => ({
  id, contextId: "mem", title: "Title " + id, information: "Info " + id, rights_mode: "public",
  createdBy: null, createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "", source: "follow_up",
}) as any;
const step = (...inputs: unknown[]) => ({ toolCalls: inputs.map((input) => ({ toolName: "search", input })) });
const SYSTEM = "You are an assistant.";

describe("memoryRecallStep", () => {
  it("does nothing at all when recall is off", async () => {
    const guard = memoryRecallStep({ followUp: undefined }, SYSTEM);
    expect(await guard({ stepNumber: 1, steps: [step({ q: "lift family 57" })] })).toBeUndefined();
  });

  it("does not search before the first step or after a step without tool calls", async () => {
    const followUp = jest.fn(async () => []);
    const guard = memoryRecallStep({ followUp }, SYSTEM);
    expect(await guard({ stepNumber: 0, steps: [] })).toBeUndefined();
    expect(await guard({ stepNumber: 1, steps: [{ toolCalls: [] }] })).toBeUndefined();
    expect(followUp).not.toHaveBeenCalled();
  });

  it("searches with what the agent asked its tools and appends new memories to the system prompt", async () => {
    const followUp = jest.fn(async () => [mem("m2")]);
    const guard = memoryRecallStep({ followUp }, SYSTEM);
    const r = await guard({ stepNumber: 1, steps: [step({ userQuery: "seal kit lift family 57", relevantKeywords: ["family 57", "seal kit"] })] });
    expect(followUp).toHaveBeenCalledWith("seal kit lift family 57");
    expect(r!.system).toContain(SYSTEM);
    expect(r!.system).toContain('item_id: "m2"');
    expect(Object.keys(r!)).toEqual(["system"]);
  });

  it("leaves the step untouched when the search finds nothing new", async () => {
    const guard = memoryRecallStep({ followUp: jest.fn(async () => []) }, SYSTEM);
    expect(await guard({ stepNumber: 1, steps: [step({ q: "lift family 57" })] })).toBeUndefined();
  });

  it("keeps the found memories in the prompt on every later step and looks at each step once", async () => {
    const followUp = jest.fn().mockResolvedValueOnce([mem("m2")]).mockResolvedValueOnce([mem("m3")]);
    const guard = memoryRecallStep({ followUp }, SYSTEM);
    const s1 = step({ q: "lift family 57" });
    await guard({ stepNumber: 1, steps: [s1] });
    // A step that only answered: nothing new to ask, the earlier find stays.
    const r2 = await guard({ stepNumber: 2, steps: [s1, { toolCalls: [] }] });
    expect(followUp).toHaveBeenCalledTimes(1);
    expect(r2!.system).toContain('item_id: "m2"');
    const r3 = await guard({ stepNumber: 3, steps: [s1, { toolCalls: [] }, step({ q: "piston ring family 57" })] });
    expect(followUp).toHaveBeenCalledTimes(2);
    expect(r3!.system).toContain('item_id: "m2"');
    expect(r3!.system).toContain('item_id: "m3"');
  });

  it("does not repeat a search for the same tool arguments", async () => {
    const followUp = jest.fn(async () => []);
    const guard = memoryRecallStep({ followUp }, SYSTEM);
    await guard({ stepNumber: 2, steps: [step({ q: "Lift Family 57" }), step({ q: "lift family 57" })] });
    expect(followUp).toHaveBeenCalledTimes(1);
  });

  it("stops after the per-answer budget", async () => {
    const followUp = jest.fn(async () => []);
    const guard = memoryRecallStep({ followUp }, SYSTEM);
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
