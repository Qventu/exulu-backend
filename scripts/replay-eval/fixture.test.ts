import {
    answerText,
    cleanStoredContent,
    cutFixture,
    fixtureFilePath,
    parseIdsFile,
    pickSpread,
    selectAssistantTurns,
    selectCutTurns,
    selectFixtures,
    type Fixture,
    type FixtureMeta,
    type StoredMessageRow,
} from "./fixture";

const LONG = "This is a long, grounded answer. ".repeat(10); // > 200 chars
const SESSION = "5b0c6c1e-0000-4000-8000-000000000001";

const meta: FixtureMeta = {
    instance: "newlift",
    set: "retrieval",
    agent: { id: "agent-1", name: "NEWTON", instructions: "Answer from the handbooks." },
};

let clock = Date.parse("2026-11-03T14:00:00.000Z");
const row = (message: Record<string, unknown>, extra: Partial<StoredMessageRow> = {}): StoredMessageRow => {
    clock += 60_000;
    return {
        message_id: message.id as string,
        session: SESSION,
        content: JSON.stringify(message),
        model: message.role === "assistant" ? "vertex-gemini-2.5-flash" : null,
        createdAt: new Date(clock).toISOString(),
        ...extra,
    };
};

const user = (id: string, text: string, metadata?: unknown) => ({ id, role: "user", parts: [{ type: "text", text }], ...(metadata ? { metadata } : {}) });
const searchPart = (id: string) => ({
    type: "tool-Context_Search",
    toolCallId: id,
    state: "output-available",
    input: { query: "Tragkraft" },
    output: { result: JSON.stringify({ chunks: [{ chunk_content: "1000 kg", chunk_id: "c1", item_id: "i1", embedding: [0.1] }] }) },
});
const assistant = (id: string, text: string, extraParts: unknown[] = [], metadata?: unknown) => ({
    id,
    role: "assistant",
    parts: [{ type: "step-start" }, ...extraParts, { type: "step-start" }, { type: "text", text }],
    ...(metadata ? { metadata } : {}),
});

describe("cutFixture", () => {
    test("cuts at the assistant message: history excludes the cut turn, tool parts are kept, answer text is separated", () => {
        const rows = [
            row(user("u1", "first question")),
            row(assistant("a1", "first answer")),
            row(user("u2", "Wie hoch ist die Tragkraft?")),
            row(assistant("a2", LONG, [searchPart("call-1")], { recalledMemories: [{ id: "m1", source: "prefetch" }] })),
            row(user("u3", "a later question")),
            row(assistant("a3", "a later answer")),
        ];
        const fixture = cutFixture(rows, "a2", { ...meta, feedback: 1 })!;
        expect(fixture).not.toBeNull();
        expect(fixture.id).toBe(`newlift:${SESSION}:a2`);
        expect(fixture.set).toBe("retrieval");
        expect(fixture.instance).toBe("newlift");
        expect(fixture.agent).toEqual(meta.agent);
        expect(fixture.model).toBe("vertex-gemini-2.5-flash");
        expect(fixture.askedAt).toBe(rows[2]!.createdAt);
        expect(fixture.history.map((m) => m.id)).toEqual(["u1", "a1"]);
        expect(fixture.historyTimes).toEqual({ u1: rows[0]!.createdAt, a1: rows[1]!.createdAt });
        expect(fixture.userMessage.id).toBe("u2");
        expect(fixture.turnToolParts).toEqual([searchPart("call-1")]);
        expect(fixture.recordedAnswer).toBe(LONG);
        expect(fixture.recalledMemories).toEqual([{ id: "m1", source: "prefetch" }]);
        expect(fixture.feedback).toBe(1);
    });

    test("returns null when the assistant message has no text answer over 200 chars", () => {
        const rows = [row(user("u1", "q")), row(assistant("a1", "short answer", [searchPart("c")]))];
        expect(cutFixture(rows, "a1", meta)).toBeNull();
        const exactly200 = [row(user("u1", "q")), row(assistant("a1", "x".repeat(200)))];
        expect(cutFixture(exactly200, "a1", meta)).toBeNull();
        const toolsOnly = [row(user("u1", "q")), row({ id: "a1", role: "assistant", parts: [searchPart("c")] })];
        expect(cutFixture(toolsOnly, "a1", meta)).toBeNull();
    });

    test("returns null for an unknown id, a user message id, or an assistant turn with no user message before it", () => {
        const rows = [row(user("u1", "q")), row(assistant("a1", LONG))];
        expect(cutFixture(rows, "nope", meta)).toBeNull();
        expect(cutFixture(rows, "u1", meta)).toBeNull();
        expect(cutFixture([row(assistant("a1", LONG))], "a1", meta)).toBeNull();
    });

    test("content containing \\u0000 is cleaned, not thrown on", () => {
        // A raw NUL inside a JSON string is invalid JSON; an escaped one parses to a NUL char.
        const rawNul = JSON.stringify(user("u1", "before after")).replace("before after", "before\u0000 after");
        const escapedNul = JSON.stringify(assistant("a1", LONG + "\u0000tail"));
        expect(escapedNul).toContain("\\u0000");
        const rows: StoredMessageRow[] = [
            { ...row(user("u1", "x")), content: rawNul },
            { ...row(assistant("a1", "x")), content: escapedNul },
        ];
        const fixture = cutFixture(rows, "a1", meta)!;
        expect(fixture).not.toBeNull();
        expect((fixture.userMessage.parts[0] as { text: string }).text).toBe("before after");
        expect(fixture.recordedAnswer).toBe(LONG + "tail");
        expect(JSON.stringify(fixture)).not.toContain("\\u0000");
    });

    test("a compaction checkpoint in the history is respected (history starts at the newest checkpoint)", () => {
        const rows = [
            row(user("u1", "old question")),
            row(assistant("a1", "old answer")),
            row(user("u2", "another old question")),
            row(assistant("a2", "another old answer")),
            row({ id: "cp", role: "assistant", parts: [{ type: "text", text: "Summary of the conversation." }], metadata: { compaction: { coversUpTo: "a1", originalTokens: 10, summaryTokens: 2, occupancyEstimate: 5 } } }),
            row(user("u3", "the cut question")),
            row(assistant("a3", LONG)),
        ];
        const fixture = cutFixture(rows, "a3", meta)!;
        expect(fixture.history.map((m) => m.id)).toEqual(["cp", "u2", "a2"]);
        // Times only for the messages the history keeps.
        expect(Object.keys(fixture.historyTimes!).sort()).toEqual(["a2", "cp", "u2"]);
    });

    test("rows are put in createdAt order before cutting", () => {
        const rows = [row(user("u1", "q")), row(assistant("a1", LONG))];
        const fixture = cutFixture([rows[1]!, rows[0]!], "a1", meta)!;
        expect(fixture.userMessage.id).toBe("u1");
        expect(fixture.history).toEqual([]);
    });

    test("leaves recalledMemories and feedback out when there are none", () => {
        const fixture = cutFixture([row(user("u1", "q")), row(assistant("a1", LONG))], "a1", meta)!;
        expect("recalledMemories" in fixture).toBe(false);
        expect("feedback" in fixture).toBe(false);
        expect("historyTimes" in fixture).toBe(false);
        expect(fixture.turnToolParts).toEqual([]);
    });
});

describe("cleanStoredContent", () => {
    test("accepts an already parsed object (jsonb) and strips NUL chars from nested strings", () => {
        expect(cleanStoredContent({ id: "x", role: "user", parts: [{ type: "text", text: "a\u0000b" }] })).toEqual({
            id: "x",
            role: "user",
            parts: [{ type: "text", text: "ab" }],
        });
    });

    test("returns null for content that is not a message", () => {
        expect(cleanStoredContent("not json")).toBeNull();
        expect(cleanStoredContent(JSON.stringify({ foo: 1 }))).toBeNull();
        expect(cleanStoredContent(JSON.stringify([1, 2]))).toBeNull();
    });
});

describe("selectAssistantTurns", () => {
    const tooled = (id: string) => assistant(id, LONG, [searchPart(`call-${id}`)]);
    const plain = (id: string) => assistant(id, LONG);
    const session = (assistants: Record<string, unknown>[]) =>
        assistants.flatMap((a, i) => [user(`u${i + 1}`, `question ${i + 1}`), a]) as never[];

    test("retrieval: a context-search tool part and a text answer over 200 chars", () => {
        const messages = session([
            tooled("a1"),
            plain("a2"),
            assistant("a3", "short", [searchPart("c3")]),
            assistant("a4", LONG, [{ ...searchPart("c4"), type: "tool-Knowledge_context_search" }]),
            assistant("a5", LONG, [{ ...searchPart("c5"), type: "tool-web_search" }]),
        ]);
        expect(selectAssistantTurns("retrieval", messages)).toEqual(["a1", "a4"]);
    });

    test("multi-turn: assistant position 3 to 6 with tool parts in an earlier turn", () => {
        const messages = session([plain("a1"), tooled("a2"), plain("a3"), plain("a4"), plain("a5"), plain("a6"), plain("a7")]);
        expect(selectAssistantTurns("multi-turn", messages)).toEqual(["a3", "a4", "a5", "a6"]);
        const noEarlierTools = session([plain("a1"), plain("a2"), tooled("a3"), plain("a4")]);
        expect(selectAssistantTurns("multi-turn", noEarlierTools)).toEqual(["a4"]);
    });

    test("late-turn: assistant position 7 or later", () => {
        const messages = session(Array.from({ length: 8 }, (_, i) => plain(`a${i + 1}`)));
        expect(selectAssistantTurns("late-turn", messages)).toEqual(["a7", "a8"]);
    });

    test("multi-turn and late-turn also need a text answer over 200 chars", () => {
        const messages = session([tooled("a1"), plain("a2"), assistant("a3", "short"), ...Array.from({ length: 5 }, (_, i) => assistant(`b${i}`, "short"))]);
        expect(selectAssistantTurns("multi-turn", messages)).toEqual([]);
        expect(selectAssistantTurns("late-turn", messages)).toEqual([]);
    });
});

describe("answerText", () => {
    test("joins the text parts of a message", () => {
        expect(answerText(assistant("a", "hello", [searchPart("c")]) as never)).toBe("hello");
    });
});

describe("fixtureFilePath", () => {
    test("one file per fixture under <dir>/<instance>/<set>/ with a filesystem-safe name", () => {
        const path = fixtureFilePath("/data/replay", { id: `newlift:${SESSION}:a/../b`, instance: "newlift", set: "late-turn" });
        expect(path).toBe(`/data/replay/newlift/late-turn/newlift_${SESSION}_a_.._b.json`);
    });

    test("refuses an instance name that would leave the fixture directory", () => {
        expect(() => fixtureFilePath("/data/replay", { id: "x", instance: "../etc", set: "retrieval" })).toThrow(/instance/);
    });
});

describe("selectCutTurns (--per-session)", () => {
    const plain = (id: string) => assistant(id, LONG);
    const session = (count: number) =>
        Array.from({ length: count }, (_, i) => [user(`u${i + 1}`, `question ${i + 1}`), plain(`a${i + 1}`)]).flat() as never[];

    test("per session 1 (the default) is today's behaviour: every eligible turn, oldest first", () => {
        const messages = session(10);
        expect(selectCutTurns("late-turn", messages)).toEqual(selectAssistantTurns("late-turn", messages));
        expect(selectCutTurns("late-turn", messages, 1)).toEqual(["a7", "a8", "a9", "a10"]);
        expect(selectCutTurns("retrieval", session(3), 3)).toEqual(selectAssistantTurns("retrieval", session(3)));
    });

    test("n=3 spreads over the eligible positions and includes the last", () => {
        expect(selectCutTurns("late-turn", session(16), 3)).toEqual(["a7", "a12", "a16"]);
        expect(selectCutTurns("late-turn", session(16), 2)).toEqual(["a7", "a16"]);
    });

    test("never two adjacent positions; a short session yields fewer rather than an adjacent pair", () => {
        expect(selectCutTurns("late-turn", session(9), 3)).toEqual(["a7", "a9"]);
        expect(selectCutTurns("late-turn", session(8), 3)).toEqual(["a8"]);
        expect(selectCutTurns("late-turn", session(7), 3)).toEqual(["a7"]);
        expect(selectCutTurns("late-turn", session(6), 3)).toEqual([]);
        expect(selectCutTurns("late-turn", session(11), 3)).toEqual(["a7", "a9", "a11"]);
    });

    test("adjacency is about assistant positions, not about the eligible list (a short answer in between breaks it)", () => {
        const messages = [
            ...(session(6) as never[]),
            user("u7", "q"), plain("a7"),
            user("u8", "q"), assistant("a8", "short"),
            user("u9", "q"), plain("a9"),
        ] as never[];
        expect(selectCutTurns("late-turn", messages, 2)).toEqual(["a7", "a9"]);
        expect(selectCutTurns("late-turn", messages, 3)).toEqual(["a7", "a9"]);
    });

    test("pickSpread is deterministic and sorted, and count 1 means the last", () => {
        const items = Array.from({ length: 10 }, (_, i) => ({ position: i + 7 }));
        expect(pickSpread(items, 4).map((t) => t.position)).toEqual([7, 10, 13, 16]);
        expect(pickSpread(items, 4)).toEqual(pickSpread(items, 4));
        expect(pickSpread(items, 1).map((t) => t.position)).toEqual([16]);
        expect(pickSpread([], 3)).toEqual([]);
    });

    test("fixture ids stay unique across cut points of one session", () => {
        const rows = (session(16) as unknown as { id: string; role: string; parts: unknown[] }[]).map((m) => row(m as never));
        const ids = selectCutTurns("late-turn", session(16), 3).map((id) => cutFixture(rows, id, { ...meta, set: "late-turn" })!.id);
        expect(new Set(ids).size).toBe(3);
        expect(ids.every((id) => id.startsWith(`newlift:${SESSION}:a`))).toBe(true);
    });
});

describe("--ids-file", () => {
    const fx = (id: string) => ({ id }) as Fixture;
    const all = ["a", "b", "c", "d"].map(fx);

    test("only the listed fixtures, in file order, with blank lines and repeats ignored", () => {
        expect(parseIdsFile("c\n\n  a \r\nc\nd\n")).toEqual(["c", "a", "d"]);
        expect(selectFixtures(all, ["c", "a", "d"], undefined).map((f) => f.id)).toEqual(["c", "a", "d"]);
    });

    test("--limit applies after the ids", () => {
        expect(selectFixtures(all, ["d", "c", "b"], 2).map((f) => f.id)).toEqual(["d", "c"]);
        expect(selectFixtures(all, undefined, 3).map((f) => f.id)).toEqual(["a", "b", "c"]);
        expect(selectFixtures(all, undefined, undefined)).toBe(all);
    });

    test("an unknown id is an error that names the count and no fixture content", () => {
        expect(() => selectFixtures(all, ["a", "nope", "nada"], undefined)).toThrow("2 id(s) with no fixture, e.g. nope, nada");
    });
});
