import { assignSides, buildJudgeContext, buildJudgePrompt, combineVerdicts, parseVerdict, swapSides, type Verdict } from "./judge";

test("sides are stable for an id and differ across ids", () => {
    expect(assignSides("x:1:2")).toEqual(assignSides("x:1:2"));
    const firsts = new Set(Array.from({ length: 200 }, (_, i) => assignSides(`inst:s${i}:m${i}`).a));
    expect(firsts).toEqual(new Set(["baseline", "candidate"]));
    const s = assignSides("x:1:2");
    expect(s.a).not.toBe(s.b);
});

test("the prompt never names which answer is the candidate", () => {
    const prompt = buildJudgePrompt({ context: [{ role: "user", text: "Earlier question" }], question: "How do I reset the unit?", a: "Press reset.", b: "Hold reset for 5 s." });
    expect(prompt).not.toMatch(/baseline|candidate|optimi/i);
    expect(prompt).toContain("Press reset.");
    expect(prompt).toContain("TIE");
    expect(prompt).toContain("user: Earlier question");
    expect(prompt).not.toMatch(/evidence|ground/i);
});

test("the conversation section is omitted when there is no context", () => {
    const prompt = buildJudgePrompt({ context: [], question: "Q", a: "x", b: "y" });
    expect(prompt).not.toContain("conversation_so_far");
});

const msg = (role: string, text: string) => ({ role, parts: [{ type: "text", text }] });

test("context: the last 4 user/assistant messages with text, each cut to 1,500 characters", () => {
    const history = [
        msg("user", "m1"),
        msg("assistant", "m2"),
        { role: "assistant", parts: [{ type: "tool-context_search", output: "huge" }] },
        msg("user", "m3"),
        msg("system", "ignored"),
        msg("assistant", "m4"),
        msg("user", "x".repeat(2000)),
    ];
    const context = buildJudgeContext(history);
    expect(context.map((m) => m.role)).toEqual(["assistant", "user", "assistant", "user"]);
    expect(context.slice(0, 3).map((m) => m.text)).toEqual(["m2", "m3", "m4"]);
    expect(context[3]!.text.length).toBe(1501);
    expect(context[3]!.text.endsWith("…")).toBe(true);
    expect(buildJudgeContext([])).toEqual([]);
});

test("parseVerdict maps A/B/TIE through the side assignment and returns null on anything else", () => {
    const flipped = { a: "candidate", b: "baseline" } as const;
    const straight = { a: "baseline", b: "candidate" } as const;
    expect(parseVerdict("A", straight)).toBe("baseline");
    expect(parseVerdict("A", flipped)).toBe("candidate");
    expect(parseVerdict(" b\n", flipped)).toBe("baseline");
    expect(parseVerdict("TIE.", straight)).toBe("tie");
    expect(parseVerdict("tie", flipped)).toBe("tie");
    expect(parseVerdict("**A**", straight)).toBe("baseline");
    expect(parseVerdict("Answer A is better", straight)).toBeNull();
    expect(parseVerdict("", straight)).toBeNull();
    expect(parseVerdict("C", straight)).toBeNull();
});

test.each<[Verdict, Verdict, Verdict]>([
    ["baseline", "baseline", "baseline"],
    ["candidate", "candidate", "candidate"],
    ["tie", "tie", "tie"],
    ["baseline", "candidate", "tie"],
    ["candidate", "baseline", "tie"],
    ["baseline", "tie", "tie"],
    ["tie", "baseline", "tie"],
    ["candidate", "tie", "tie"],
    ["tie", "candidate", "tie"],
])("combineVerdicts(%s, %s) is %s", (first, swapped, expected) => {
    expect(combineVerdicts(first, swapped)).toBe(expected);
});

test("swapSides exchanges the two labels", () => {
    expect(swapSides({ a: "baseline", b: "candidate" })).toEqual({ a: "candidate", b: "baseline" });
    expect(swapSides(swapSides(assignSides("x:1:2")))).toEqual(assignSides("x:1:2"));
});
