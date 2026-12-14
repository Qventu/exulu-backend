import type { UIMessage } from "ai";
import { ARMS, LEGACY_CLOCK_PREFIX, type ArmRequest } from "./arms";
import type { Fixture } from "./fixture";
import { CONTEXT_CITATION_BLOCK, DEFAULT_INSTRUCTIONS } from "../../src/exulu/system-prompt";
import { TURN_CONTEXT_OPEN } from "../../src/exulu/turn-context";

const bulkyChunk = (i: number) => ({
    chunk_content: `Die Tragkraft der Anlage ${i} beträgt 1000 kg.`,
    chunk_id: `chunk-${i}`,
    chunk_index: i,
    item_id: `item-${i}`,
    item_name: `Handbuch ${i}.pdf`,
    context: "handbooks",
    // Fields the stage-1 slimming drops.
    embedding: Array.from({ length: 40 }, (_, k) => k / 40),
    chunk_created_at: "2026-01-01T00:00:00.000Z",
    chunk_cosine_distance: 0.12,
    chunk_hybrid_score: 0.9,
});

const searchPart = (id: string, n: number) => ({
    type: "tool-Context_Search",
    toolCallId: id,
    state: "output-available",
    input: { query: "Tragkraft" },
    output: { result: JSON.stringify({ chunks: Array.from({ length: n }, (_, i) => bulkyChunk(i)) }) },
});

const memory = {
    id: "mem-1",
    contextId: "memories",
    title: "Preferred units",
    information: "Always give loads in kg.",
    rights_mode: "public",
    createdBy: { id: 7, name: "Ada" },
    createdAt: "2026-10-01T09:00:00.000Z",
    updatedAt: "2026-10-01T09:00:00.000Z",
    source: "prefetch",
};

const fixture = (over: Partial<Fixture> = {}): Fixture => ({
    id: "newlift:s1:a2",
    set: "retrieval",
    instance: "newlift",
    agent: { id: "agent-1", name: "NEWTON", instructions: "You answer questions about lifts from the handbooks." },
    model: "vertex-gemini-2.5-flash",
    askedAt: "2026-11-03T14:25:00.000Z",
    history: [
        { id: "u1", role: "user", parts: [{ type: "text", text: "Welche Anlagen gibt es?" }] },
        { id: "a1", role: "assistant", parts: [{ type: "step-start" }, searchPart("call-0", 3), { type: "step-start" }, { type: "text", text: "Es gibt drei Anlagen." }] },
    ] as UIMessage[],
    userMessage: { id: "u2", role: "user", parts: [{ type: "text", text: "Wie hoch ist die Tragkraft der Anlage 1?" }] } as UIMessage,
    turnToolParts: [searchPart("call-1", 3)],
    recordedAnswer: "Die Tragkraft beträgt 1000 kg.",
    recalledMemories: [memory, { ...memory, id: "mem-2", title: "Found by search", source: "knowledge_search" }],
    ...over,
});

const lastUser = (req: ArmRequest) => [...req.messages].reverse().find((m) => m.role === "user")!;
const textOf = (content: unknown): string =>
    typeof content === "string" ? content : (content as { type: string; text?: string }[]).map((p) => p.text ?? "").join("\n");

/** The message that carries the cut turn's user question (the final-answer instruction comes after it). */
const questionMessage = (req: ArmRequest) =>
    req.messages.find((m) => m.role === "user" && textOf(m.content).includes("Wie hoch ist die Tragkraft"))!;

describe("replay arms", () => {
    test("today: the system prompt contains the recorded time; stage1: it does not, the last user message does", async () => {
        const today = await ARMS.today.build(fixture());
        const stage1 = await ARMS.stage1.build(fixture());

        // Old formatting of askedAt, in UTC: 11/3/2026, 2:25:00 PM.
        expect(today.system).toContain(`${LEGACY_CLOCK_PREFIX}11/3/2026 and the current time is 2:25:00 PM.`);
        expect(textOf(questionMessage(today).content)).not.toContain(TURN_CONTEXT_OPEN);

        expect(stage1.system).not.toContain("2026");
        expect(stage1.system).not.toContain("current date");
        const question = textOf(questionMessage(stage1).content);
        expect(question.startsWith(TURN_CONTEXT_OPEN)).toBe(true);
        expect(question).toContain("The current date is 2026-11-03 and the current time is 14:25 UTC.");
        // The final-answer instruction is the last user message.
        expect(textOf(lastUser(stage1).content)).toMatch(/last step for this turn/);
    });

    test("today keeps the pre-Stage-1 order: instructions, clock, memory, guardrail, citation block", async () => {
        const { system } = await ARMS.today.build(fixture());
        const at = (s: string) => system.indexOf(s);
        expect(system.startsWith("You answer questions about lifts from the handbooks.\n\n" + LEGACY_CLOCK_PREFIX)).toBe(true);
        expect(at(LEGACY_CLOCK_PREFIX)).toBeLessThan(at("Memories:"));
        expect(at("Memories:")).toBeLessThan(at("When a tool execution is not approved"));
        expect(at("When a tool execution is not approved")).toBeLessThan(at("When you use a context search tool"));
        expect(system.endsWith(CONTEXT_CITATION_BLOCK)).toBe(true);
    });

    test("both arms carry the same prefetch memories, and only those", async () => {
        const today = await ARMS.today.build(fixture());
        const stage1 = await ARMS.stage1.build(fixture());
        expect(today.system).toContain('item_id: "mem-1"');
        expect(today.system).not.toContain("mem-2");
        expect(stage1.system).not.toContain("mem-1");
        const question = textOf(questionMessage(stage1).content);
        expect(question).toContain('item_id: "mem-1"');
        expect(question).not.toContain("mem-2");
    });

    test("without instructions both arms fall back to the default sentence", async () => {
        const f = fixture({ agent: { id: "a", name: "n", instructions: "" } });
        expect((await ARMS.today.build(f)).system.startsWith(DEFAULT_INSTRUCTIONS + "\n\n")).toBe(true);
        expect((await ARMS.stage1.build(f)).system.startsWith(DEFAULT_INSTRUCTIONS + "\n\n")).toBe(true);
    });

    test("the citation block is left out when no context search ran", async () => {
        const f = fixture({ history: [], turnToolParts: [] });
        expect((await ARMS.today.build(f)).system).not.toContain("When you use a context search tool");
        expect((await ARMS.stage1.build(f)).system).not.toContain("When you use a context search tool");
    });

    test("the answer-language line is added in both arms when the agent data gives one, last in each layout", async () => {
        const f = fixture({ agent: { id: "a", name: "n", instructions: "Antworte knapp.", response_language: "auto" } });
        const today = await ARMS.today.build(f);
        const stage1 = await ARMS.stage1.build(f);
        expect(today.system).toMatch(/Response language: The user's latest message is written in German\.[^\n]*$/);
        const question = textOf(questionMessage(stage1).content);
        expect(question).toMatch(/Response language: The user's latest message is written in German\.[^\n]*\n\n<\/turn-context>/);
        expect(stage1.system).not.toContain("Response language");

        const off = fixture();
        expect((await ARMS.today.build(off)).system).not.toContain("Response language");
        expect(textOf(questionMessage(await ARMS.stage1.build(off)).content)).not.toContain("Response language");
    });

    test("stage1 keeps the evidence of a search result stored in the older step-based shape", async () => {
        const legacyPart = (id: string) => ({
            type: "tool-Context_Search",
            toolCallId: id,
            state: "output-available",
            input: { query: "Tragkraft" },
            output: {
                result: JSON.stringify({
                    chunks: [],
                    steps: [
                        { name: "search", chunks: [1, 2].map((i) => ({ ...bulkyChunk(i), chunk_content: `Legacy Inhalt ${i}` })) },
                        { name: "rerank", chunks: [{ ...bulkyChunk(2), chunk_content: "Legacy Inhalt 2" }] },
                    ],
                }),
            },
        });
        const f = fixture({
            history: [
                { id: "u1", role: "user", parts: [{ type: "text", text: "Welche Anlagen gibt es?" }] },
                { id: "a1", role: "assistant", parts: [{ type: "step-start" }, legacyPart("call-0"), { type: "step-start" }, { type: "text", text: "Zwei." }] },
            ] as UIMessage[],
            turnToolParts: [],
        });
        const flat = JSON.stringify((await ARMS.stage1.build(f)).messages);
        expect(flat).toContain("Legacy Inhalt 1");
        expect(flat).toContain("Legacy Inhalt 2");
        expect(flat).toContain("chunk-1");
        expect(flat).toContain("chunk-2");
        expect(flat).not.toContain("embedding");
    });

    test("stage1 request is smaller than today for a fixture with a search result", async () => {
        const today = await ARMS.today.build(fixture());
        const stage1 = await ARMS.stage1.build(fixture());
        expect(JSON.stringify(stage1).length).toBeLessThan(JSON.stringify(today).length);
        // The slimmed output still holds the content and citation fields, in history and in the cut turn.
        const flat = JSON.stringify(stage1.messages);
        expect(flat).not.toContain("embedding");
        expect(flat).not.toContain("chunk_cosine_distance");
        expect(flat).toContain("chunk-0");
        expect(JSON.stringify(today.messages)).toContain("chunk_cosine_distance");
    });

    test("neither arm sends a structured tool part", async () => {
        for (const arm of Object.values(ARMS)) {
            const req = await arm.build(fixture());
            expect(req.messages.some((m) => m.role === "tool")).toBe(false);
            for (const m of req.messages) {
                if (!Array.isArray(m.content)) continue;
                for (const part of m.content as { type: string }[]) {
                    expect(["tool-call", "tool-result", "tool-approval-request", "tool-approval-response"]).not.toContain(part.type);
                }
            }
            const flat = JSON.stringify(req.messages);
            // The tool history is there, as prose.
            expect(flat).toContain('Earlier, the assistant ran the \\"Context_Search\\" tool');
            expect(flat).toContain('The \\"Context_Search\\" tool returned:');
            // The final-answer instruction closes the request.
            expect(req.messages[req.messages.length - 1]).toMatchObject({ role: "user" });
            expect(textOf(req.messages[req.messages.length - 1]!.content)).toMatch(/last step for this turn/);
        }
    });

    test("file parts become a text note instead of a (likely expired) URL", async () => {
        const f = fixture({
            userMessage: {
                id: "u2",
                role: "user",
                parts: [
                    { type: "file", mediaType: "application/pdf", filename: "LV.pdf", url: "https://s3.example/signed?x=1" },
                    { type: "text", text: "Wie hoch ist die Tragkraft der Anlage 1?" },
                ],
            } as UIMessage,
        });
        for (const arm of Object.values(ARMS)) {
            const flat = JSON.stringify((await arm.build(f)).messages);
            expect(flat).not.toContain("s3.example");
            expect(flat).toContain("[attached file: LV.pdf]");
        }
    });

    test("building the same fixture twice gives identical requests", async () => {
        for (const arm of Object.values(ARMS)) {
            const first = await arm.build(fixture());
            const second = await arm.build(fixture());
            expect(second).toEqual(first);
            expect(JSON.stringify(second)).toBe(JSON.stringify(first));
        }
    });

    test("building does not mutate the fixture", async () => {
        const f = fixture();
        const before = JSON.stringify(f);
        await ARMS.today.build(f);
        await ARMS.stage1.build(f);
        expect(JSON.stringify(f)).toBe(before);
    });

    describe("stage1 turn-context blocks on history user messages", () => {
        const blocksIn = (req: ArmRequest) =>
            req.messages
                .filter((m) => m.role === "user" && Array.isArray(m.content))
                .map((m) => textOf(m.content))
                .filter((t) => t.startsWith(TURN_CONTEXT_OPEN));
        const threeTurns = (over: Partial<Fixture> = {}) =>
            fixture({
                history: [
                    { id: "u1", role: "user", parts: [{ type: "text", text: "Welche Anlagen gibt es?" }] },
                    { id: "a1", role: "assistant", parts: [{ type: "step-start" }, searchPart("call-0", 1), { type: "text", text: "Drei." }], metadata: { recalledMemories: [{ ...memory, id: "mem-old" }] } },
                    { id: "u2", role: "user", parts: [{ type: "text", text: "Und welche ist die neueste?" }] },
                    { id: "a2", role: "assistant", parts: [{ type: "text", text: "Anlage 3." }] },
                ] as UIMessage[],
                historyTimes: { u1: "2026-11-01T08:05:00.000Z", a1: "2026-11-01T08:06:00.000Z", u2: "2026-11-02T09:10:00.000Z", a2: "2026-11-02T09:11:00.000Z" },
                ...over,
            });

        test("each of the three user messages carries its own block, the cut message's last", async () => {
            const req = await ARMS.stage1.build(threeTurns());
            const blocks = blocksIn(req);
            expect(blocks).toHaveLength(3);
            expect(blocks[0]).toContain("The current date is 2026-11-01 and the current time is 08:05 UTC.");
            expect(blocks[1]).toContain("The current date is 2026-11-02 and the current time is 09:10 UTC.");
            expect(blocks[2]).toContain("The current date is 2026-11-03 and the current time is 14:25 UTC.");
            // Each turn's own memories: the first turn's answer recorded mem-old, the second none.
            expect(blocks[0]).toContain('item_id: "mem-old"');
            expect(blocks[0]).not.toContain('item_id: "mem-1"');
            expect(blocks[1]).not.toContain("Memories:");
            expect(blocks[2]).toContain('item_id: "mem-1"');
            // The cut message's block is the last one in the request, on the cut question.
            const lastBlockMessage = [...req.messages].reverse().find((m) => m.role === "user" && Array.isArray(m.content) && textOf(m.content).startsWith(TURN_CONTEXT_OPEN))!;
            expect(textOf(lastBlockMessage.content)).toContain("Wie hoch ist die Tragkraft der Anlage 1?");
            // Today is unchanged: no blocks, one clock (the current one) in the system prompt.
            const today = await ARMS.today.build(threeTurns());
            expect(blocksIn(today)).toHaveLength(0);
            expect(today.system).toContain("11/3/2026");
            expect(today.system).not.toContain("11/1/2026");
        });

        test("each history block states its own turn's answer language", async () => {
            const req = await ARMS.stage1.build(threeTurns({ agent: { id: "a", name: "n", instructions: "x", response_language: "auto" } }));
            const blocks = blocksIn(req);
            expect(blocks).toHaveLength(3);
            for (const block of blocks) expect(block).toContain("Response language: The user's latest message is written in German.");
        });

        test("a history user message with a stored block is passed through byte-identical", async () => {
            const stored = "<turn-context>\n\nstored block from the live turn\n\n</turn-context>";
            const f = threeTurns();
            f.history[0] = { ...f.history[0]!, metadata: { turnContext: stored } } as UIMessage;
            const blocks = blocksIn(await ARMS.stage1.build(f));
            expect(blocks).toHaveLength(3);
            expect(blocks[0]).toBe(stored + "\nWelche Anlagen gibt es?");
            expect(blocks[1]).toContain("2026-11-02");
        });

        test("a history user message without a recorded time gets no block", async () => {
            const f = threeTurns({ historyTimes: { a1: "2026-11-01T08:06:00.000Z", u2: "2026-11-02T09:10:00.000Z" } });
            const req = await ARMS.stage1.build(f);
            const blocks = blocksIn(req);
            expect(blocks).toHaveLength(2);
            expect(blocks[0]).toContain("2026-11-02");
            expect(JSON.stringify(req.messages)).not.toContain("2026-11-01");
            // No times at all: only the cut message has a block.
            expect(blocksIn(await ARMS.stage1.build(threeTurns({ historyTimes: undefined })))).toHaveLength(1);
        });

        test("building a three-turn fixture twice gives identical requests", async () => {
            const first = await ARMS.stage1.build(threeTurns());
            const second = await ARMS.stage1.build(threeTurns());
            expect(JSON.stringify(second)).toBe(JSON.stringify(first));
        });
    });

    test("the two arms have the ids today and stage1", () => {
        expect(ARMS.today.id).toBe("today");
        expect(ARMS.stage1.id).toBe("stage1");
    });
});

describe("stage 2a arms (cap, dedupe, both)", () => {
    // Content must differ per chunk, or the dedupe would see repeats inside one result.
    const hit = (i: number, score?: number, size = 40) => ({
        chunk_content: `Chunk ${i}: ` + `Inhalt ${i} `.repeat(size),
        chunk_id: `chunk-${i}`,
        chunk_index: i,
        item_id: `item-${i}`,
        item_name: `Handbuch ${i}.pdf`,
        context: "handbooks",
        embedding: [0.1, 0.2],
        ...(score === undefined ? {} : { rerank_score: score }),
    });
    const part = (id: string, hits: object[]) => ({
        type: "tool-Context_Search",
        toolCallId: id,
        state: "output-available",
        input: { query: "q" },
        output: { result: JSON.stringify({ chunks: hits }) },
    });
    const withSearches = (...searches: object[][]) =>
        fixture({
            history: [],
            turnToolParts: searches.map((hits, i) => part(`call-${i}`, hits)),
        });
    const json = (req: ArmRequest) => JSON.stringify(req);
    /** The request text with the hit_ref tags removed, escaped or not. */
    const withoutTags = (text: string) => text.replace(/(\\*")hit_ref\1:\1h[0-9a-f]{8}\1,/g, "");

    test("dedupe differs from stage1 only by the hit_ref tags for a single search", async () => {
        const f = withSearches([hit(1), hit(2), hit(3)]);
        const stage1 = json(await ARMS.stage1.build(f));
        const dedupe = json(await ARMS.dedupe.build(f));
        expect(dedupe).not.toBe(stage1);
        expect(dedupe).toMatch(/hit_ref/);
        expect(dedupe).not.toContain("same_as");
        expect(withoutTags(dedupe)).toBe(stage1);
    });

    test("for two overlapping searches the second result carries same_as references to the first", async () => {
        const f = withSearches([hit(1), hit(2), hit(3)], [hit(2), hit(3), hit(4)]);
        const stage1 = json(await ARMS.stage1.build(f));
        const dedupe = json(await ARMS.dedupe.build(f));
        expect(stage1).not.toContain("same_as");
        expect(dedupe.match(/same_as/g)).toHaveLength(2);
        expect(dedupe.length).toBeLessThan(stage1.length + 300);
        // The repeated content is sent once.
        expect(dedupe.match(/Chunk 2: /g)).toHaveLength(1);
        expect(stage1.match(/Chunk 2: /g)).toHaveLength(2);
    });

    test("cap20k equals stage1 for a small result and omits the weakest hits of a large scored one", async () => {
        const small = withSearches([hit(1, 0.9), hit(2, 0.5)]);
        expect(await ARMS.cap20k.build(small)).toEqual(await ARMS.stage1.build(small));

        // 12 hits of ~3k tokens each: far above the 20k cap.
        const large = withSearches(Array.from({ length: 12 }, (_, i) => hit(i, 1 - i / 20, 1500)));
        const stage1 = json(await ARMS.stage1.build(large));
        const capped = json(await ARMS.cap20k.build(large));
        expect(stage1).not.toContain("omitted_hits");
        expect(capped).toMatch(/omitted_hits\\*"+:\d+/);
        expect(capped).toContain("Chunk 0: ");
        expect(capped).not.toContain("Chunk 11: ");
        expect(capped.length).toBeLessThan(stage1.length);
    });

    test("cap20k also caps a large scored search result that sits in the stored history", async () => {
        const large = Array.from({ length: 12 }, (_, i) => hit(i, 1 - i / 20, 1500));
        const f = fixture({
            history: [
                { id: "u1", role: "user", parts: [{ type: "text", text: "Frage" }] },
                { id: "a1", role: "assistant", parts: [{ type: "step-start" }, part("call-h", large), { type: "step-start" }, { type: "text", text: "Antwort" }] },
            ] as UIMessage[],
            turnToolParts: [],
        });
        const stage1 = json(await ARMS.stage1.build(f));
        const capped = json(await ARMS.cap20k.build(f));
        expect(stage1).not.toContain("omitted_hits");
        expect(capped).toMatch(/omitted_hits\\*"+:\d+/);
        expect(capped).not.toContain("Chunk 11: ");
    });

    test("stage2a is the cap first, then the dedupe", async () => {
        const large = withSearches(
            Array.from({ length: 12 }, (_, i) => hit(i, 1 - i / 20, 1500)),
            Array.from({ length: 12 }, (_, i) => hit(i, 1 - i / 20, 1500)),
        );
        const both = await ARMS.stage2a.build(large);
        const text = json(both);
        expect(text).toMatch(/omitted_hits/);
        expect(text).toMatch(/same_as/);
        expect(text).toMatch(/hit_ref/);
        // Not what dedupe alone gives (it has no omitted hits), nor the cap alone (no references).
        expect(text).not.toBe(json(await ARMS.dedupe.build(large)));
        expect(text).not.toBe(json(await ARMS.cap20k.build(large)));
        // Dedupe on top of the capped hits: removing tags leaves the cap arm's request except for the references.
        expect(text.match(/Chunk 0: /g)).toHaveLength(1);
    });

    test.each(["cap20k", "dedupe", "stage2a"] as const)("%s is deterministic and does not mutate the stored fixture", async (id) => {
        const f = withSearches(Array.from({ length: 12 }, (_, i) => hit(i, 1 - i / 20, 1500)), [hit(1, 0.9), hit(30, 0.4)]);
        const before = JSON.stringify(f);
        const first = await ARMS[id].build(f);
        const second = await ARMS[id].build(f);
        expect(second).toEqual(first);
        expect(json(second)).toBe(json(first));
        expect(JSON.stringify(f)).toBe(before);
    });

    test("the arm ids are selectable by name", () => {
        for (const id of ["cap20k", "dedupe", "stage2a"] as const) expect(ARMS[id].id).toBe(id);
    });

    describe("old tool outputs (collapse3, collapse1)", () => {
        // Seven turns: six in the history, the cut question is the seventh with its own tool output.
        const marker = (n: number) => `OUTPUT-OF-TURN-${n}`;
        const longOutput = (n: number) => `${marker(n)} ` + `Zeile ${n} `.repeat(400) + `ENDE-${n}`;
        const toolPart = (n: number) => ({
            type: "tool-Lookup",
            toolCallId: `lookup-${n}`,
            state: "output-available",
            input: { n },
            output: longOutput(n),
        });
        const sevenTurns = (): Fixture =>
            fixture({
                history: Array.from({ length: 6 }, (_, k) => k + 1).flatMap((n) => [
                    { id: `u${n}`, role: "user", parts: [{ type: "text", text: `Frage ${n}` }] },
                    { id: `a${n}`, role: "assistant", parts: [{ type: "step-start" }, toolPart(n), { type: "step-start" }, { type: "text", text: `Antwort ${n}` }] },
                ]) as UIMessage[],
                turnToolParts: [toolPart(7)],
            });
        const shortened = (text: string, n: number) => !text.includes(`ENDE-${n}`) && text.includes(marker(n));

        test("collapse3 shortens turns 1 to 3 and keeps turns 4 to 7 whole", async () => {
            const text = json(await ARMS.collapse3.build(sevenTurns()));
            for (const n of [1, 2, 3]) expect(shortened(text, n)).toBe(true);
            for (const n of [4, 5, 6, 7]) expect(text).toContain(`ENDE-${n}`);
            expect(text).toContain("Shortened by session optimization");
        });

        test("collapse1 shortens turns 1 to 6 and never the current turn", async () => {
            const text = json(await ARMS.collapse1.build(sevenTurns()));
            for (const n of [1, 2, 3, 4, 5, 6]) expect(shortened(text, n)).toBe(true);
            expect(text).toContain("ENDE-7");
            expect(text).toContain(`Zeile 7 `.repeat(400));
        });

        test("the dedupe arm leaves all seven outputs whole", async () => {
            const text = json(await ARMS.dedupe.build(sevenTurns()));
            for (const n of [1, 2, 3, 4, 5, 6, 7]) expect(text).toContain(`ENDE-${n}`);
            expect(text).not.toContain("Shortened by session optimization");
        });

        test("a short history is left alone, and both arms are deterministic and leave the fixture untouched", async () => {
            expect(json(await ARMS.collapse3.build(fixture()))).toBe(json(await ARMS.dedupe.build(fixture())));
            const f = sevenTurns();
            const before = JSON.stringify(f);
            for (const id of ["collapse3", "collapse1"] as const) {
                expect(json(await ARMS[id].build(f))).toBe(json(await ARMS[id].build(f)));
            }
            expect(JSON.stringify(f)).toBe(before);
        });

        test("the arm ids are selectable by name", () => {
            for (const id of ["collapse3", "collapse1"] as const) expect(ARMS[id].id).toBe(id);
        });
    });
});
