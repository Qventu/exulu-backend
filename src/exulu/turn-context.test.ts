import { buildTurnContext, withTurnContext, TURN_CONTEXT_OPEN, TURN_CONTEXT_CLOSE } from "./turn-context";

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
