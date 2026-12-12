import { convertToModelMessages, type UIMessage } from "ai";
import { attachTurnContext, buildTurnContext, withTurnContext, TURN_CONTEXT_OPEN, TURN_CONTEXT_CLOSE } from "./turn-context";

const now = new Date("2026-12-12T09:41:27Z");

describe("turn context block", () => {
  it("gives the time to the minute, never the second", () => {
    const a = buildTurnContext({ now });
    const b = buildTurnContext({ now: new Date("2026-12-12T09:41:58Z") });
    expect(a).toBe(b);
    expect(a).not.toMatch(/:\d\d:\d\d/);
  });

  it("holds only date and time when nothing volatile is given", () => {
    const block = buildTurnContext({ now });
    expect(block.startsWith(TURN_CONTEXT_OPEN)).toBe(true);
    expect(block.endsWith(TURN_CONTEXT_CLOSE)).toBe(true);
    expect(block).toContain("current date");
    expect(block).toContain("2026-12-12");
    expect(block).toContain("09:41");
  });

  it("orders sections: time, memory, files, language", () => {
    const block = buildTurnContext({ now, memoryContext: "MEM", fileListing: "FILES", answerLanguage: "LANG" });
    expect(block.indexOf("current date")).toBeLessThan(block.indexOf("MEM"));
    expect(block.indexOf("MEM")).toBeLessThan(block.indexOf("FILES"));
    expect(block.indexOf("FILES")).toBeLessThan(block.indexOf("LANG"));
  });

  it("prepends the stored block as a text part and leaves the input untouched", () => {
    const msg = { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }], metadata: { turnContext: "<turn-context>X</turn-context>" } };
    const out = withTurnContext([msg as never]);
    expect(out[0].parts[0]).toEqual({ type: "text", text: "<turn-context>X</turn-context>" });
    expect(out[0].parts[1]).toEqual({ type: "text", text: "hi" });
    expect(msg.parts).toHaveLength(1);
  });

  it("passes messages without a stored block, and assistant messages, through by reference", () => {
    const user = { id: "u0", role: "user", parts: [{ type: "text", text: "old" }] };
    const asst = { id: "a0", role: "assistant", parts: [{ type: "text", text: "x" }], metadata: { turnContext: "nope" } };
    const out = withTurnContext([user as never, asst as never]);
    expect(out[0]).toBe(user);
    expect(out[1]).toBe(asst);
  });
});

describe("attachTurnContext", () => {
  const block = buildTurnContext({ now });

  it("stores the block on the final message when it is a user message, keeping its metadata", () => {
    const older = { id: "u0", role: "user", parts: [{ type: "text", text: "old" }] };
    const asst = { id: "a0", role: "assistant", parts: [{ type: "text", text: "x" }] };
    const current = { id: "u1", role: "user", parts: [{ type: "text", text: "new" }], metadata: { compaction: { coversUpTo: "a0" } } };
    const out = attachTurnContext([older, asst, current] as never, block);
    expect(out[0]).toBe(older);
    expect(out[1]).toBe(asst);
    expect(out[2]!.metadata).toEqual({ compaction: { coversUpTo: "a0" }, turnContext: block });
    expect(out[2]!.parts).toBe(current.parts);
    expect(current.metadata).toEqual({ compaction: { coversUpTo: "a0" } });
  });

  it("attaches nothing when the final message is not a user message (approval continuation)", () => {
    const user = { id: "u1", role: "user", parts: [{ type: "text", text: "delete it" }] };
    const asst = {
      id: "a1",
      role: "assistant",
      parts: [{ type: "tool-delete", toolCallId: "c1", state: "approval-responded", input: {}, approval: { id: "ap1", approved: true } }],
    };
    const input = [user, asst] as never;
    const out = attachTurnContext(input, block);
    expect(out).toBe(input);
    expect((out[0] as { metadata?: unknown }).metadata).toBeUndefined();
    expect((out[1] as { metadata?: unknown }).metadata).toBeUndefined();
  });

  it("leaves an empty history alone", () => {
    expect(attachTurnContext([], block)).toEqual([]);
  });
});

describe("conversion of a stored history", () => {
  test("a session whose earlier user messages have no stored block still converts", async () => {
    const oldUserMessageWithoutMetadata = { id: "u0", role: "user", parts: [{ type: "text", text: "first question" }] } as UIMessage;
    const oldAssistantMessage = { id: "a0", role: "assistant", parts: [{ type: "text", text: "first answer" }] } as UIMessage;
    const [newUserMessageWithBlock] = attachTurnContext(
      [{ id: "u1", role: "user", parts: [{ type: "text", text: "second question" }] } as UIMessage],
      buildTurnContext({ now }),
    );
    const history = [oldUserMessageWithoutMetadata, oldAssistantMessage, newUserMessageWithBlock!];
    const model = await convertToModelMessages(withTurnContext(history));
    expect(model).toHaveLength(3);
    expect(JSON.stringify(model[0])).not.toContain("<turn-context>");
    expect(JSON.stringify(model[0])).toContain("first question");
    expect(JSON.stringify(model[model.length - 1])).toContain("<turn-context>");
    expect(JSON.stringify(model[model.length - 1])).toContain("second question");
  });

  test("the same stored history converts to byte-identical model input", async () => {
    const [stored] = attachTurnContext(
      [{ id: "u1", role: "user", parts: [{ type: "text", text: "q" }] } as UIMessage],
      buildTurnContext({ now }),
    );
    const reloaded = JSON.parse(JSON.stringify(stored)) as UIMessage;
    const a = JSON.stringify(await convertToModelMessages(withTurnContext([stored!])));
    const b = JSON.stringify(await convertToModelMessages(withTurnContext([reloaded])));
    expect(a).toBe(b);
  });
});
