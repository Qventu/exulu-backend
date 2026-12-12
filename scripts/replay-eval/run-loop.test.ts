import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Arm, ArmRequest } from "./arms";
import { createBudget } from "./budget";
import type { Fixture } from "./fixture";
import { formatSummary, tally } from "./report";
import {
    MAX_CONSECUTIVE_ERRORS,
    MissingCostError,
    costFromHeaders,
    readResultLines,
    runLoop,
    type Generate,
    type Judge,
    type LoopInput,
} from "./run-loop";

const MARKER = "SECRET-CUSTOMER-MARKER-7731";

const fixture = (n: number): Fixture => ({
    id: `inst:s${n}:m${n}`,
    set: "retrieval",
    instance: "inst",
    agent: { id: "a", name: "A", instructions: `Instructions ${MARKER}` },
    model: "model-x",
    askedAt: "2026-11-03T14:00:00.000Z",
    history: [],
    userMessage: { id: `u${n}`, role: "user", parts: [{ type: "text", text: `Question ${n} ${MARKER}` }] },
    turnToolParts: [],
    recordedAnswer: `Recorded ${MARKER}`,
});

const arm = (id: string): Arm => ({
    id,
    build: async (f) => ({ system: id, messages: [{ role: "user", content: `${id} chunk-${f.id}` }] }) as ArmRequest,
});

let dir: string;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-loop-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const makeInput = (over: Partial<LoopInput> & { fixtures: Fixture[] }): LoopInput => ({
    baseline: arm("today"),
    candidate: arm("stage1"),
    resultsFile: path.join(dir, "results", "run.jsonl"),
    answersDir: path.join(dir, "results", "run", "answers"),
    budget: createBudget(path.join(dir, "budget.json"), 100),
    generate: async () => ({ text: `answer ${MARKER}`, costUsd: 0.1, usage: { inputTokens: 10, outputTokens: 5 } }),
    judge: async () => ({ text: "TIE", costUsd: 0.01 }),
    judgeModel: "judge-model",
    usdEur: 0.92,
    ...over,
});

test("a fixture already in the results file is skipped", async () => {
    const fixtures = [fixture(1), fixture(2)];
    const first = makeInput({ fixtures: [fixtures[0]!] });
    await runLoop(first);
    const generate = jest.fn<ReturnType<Generate>, Parameters<Generate>>(async () => ({ text: "a", costUsd: 0.1 }));
    const outcome = await runLoop(makeInput({ fixtures, generate }));
    expect(outcome).toMatchObject({ done: 1, skipped: 1, stopped: "complete" });
    expect(generate).toHaveBeenCalledTimes(2); // both arms of fixture 2 only
    expect(readResultLines(first.resultsFile).map((l) => l.id)).toEqual([fixtures[0]!.id, fixtures[1]!.id]);
});

test("the loop stops cleanly, without calling generate, when the budget cannot cover the next call", async () => {
    const budget = createBudget(path.join(dir, "budget.json"), 100);
    budget.add(99.8); // 0.2 left, the default estimate is 0.5
    const generate = jest.fn<ReturnType<Generate>, Parameters<Generate>>();
    const judge = jest.fn<ReturnType<Judge>, Parameters<Judge>>();
    const outcome = await runLoop(makeInput({ fixtures: [fixture(1)], budget, generate, judge }));
    expect(outcome).toMatchObject({ done: 0, stopped: "budget" });
    expect(generate).not.toHaveBeenCalled();
    expect(judge).not.toHaveBeenCalled();
});

test("after the first call the estimate is the largest single call seen so far", async () => {
    const budget = createBudget(path.join(dir, "budget.json"), 1);
    // Each call costs 0.4 EUR (0.4348 USD at 0.92): the first two fit, a third would reach 1.2.
    const generate: Generate = async () => ({ text: "a", costUsd: 0.4 / 0.92 });
    const judge = jest.fn<ReturnType<Judge>, Parameters<Judge>>();
    const outcome = await runLoop(makeInput({ fixtures: [fixture(1)], budget, generate, judge }));
    expect(outcome.stopped).toBe("budget");
    expect(judge).not.toHaveBeenCalled();
    expect(budget.spentEur()).toBeCloseTo(0.8, 5);
});

test("calls happen strictly one after another", async () => {
    let active = 0;
    let overlap = false;
    let calls = 0;
    const tick = async (text: string) => {
        active += 1;
        if (active > 1) overlap = true;
        calls += 1;
        await new Promise((r) => setTimeout(r, 2));
        active -= 1;
        return { text, costUsd: 0.01 };
    };
    await runLoop(makeInput({ fixtures: [fixture(1), fixture(2), fixture(3)], generate: () => tick("a"), judge: () => tick("A") }));
    expect(calls).toBe(9);
    expect(overlap).toBe(false);
});

test("a failing call is recorded as an error line and the loop continues; 5 errors in a row stop it", async () => {
    let n = 0;
    // Fixture 1 fails on its first call, fixture 2 succeeds.
    const generate: Generate = async () => {
        n += 1;
        if (n === 1) throw new Error("gateway timeout");
        return { text: "a", costUsd: 0.01 };
    };
    const input = makeInput({ fixtures: [fixture(1), fixture(2)], generate });
    const outcome = await runLoop(input);
    expect(outcome).toMatchObject({ done: 1, errors: 1, stopped: "complete" });
    const lines = fs.readFileSync(input.resultsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ id: fixture(1).id, error: "gateway timeout" });
    expect(lines[1]).toMatchObject({ id: fixture(2).id, verdict: "tie" });

    const failing = makeInput({
        fixtures: Array.from({ length: 8 }, (_, i) => fixture(10 + i)),
        resultsFile: path.join(dir, "failing.jsonl"),
        generate: async () => {
            throw new Error("boom");
        },
    });
    const stopped = await runLoop(failing);
    expect(stopped).toMatchObject({ errors: MAX_CONSECUTIVE_ERRORS, stopped: "errors" });
});

test("an unparseable judge reply is an error line, not a verdict", async () => {
    const input = makeInput({ fixtures: [fixture(1)], judge: async () => ({ text: "I think A", costUsd: 0.01 }) });
    const outcome = await runLoop(input);
    expect(outcome).toMatchObject({ done: 0, errors: 1 });
    expect(readResultLines(input.resultsFile)).toEqual([]);
});

test("a missing cost header stops the run", async () => {
    const generate: Generate = async () => {
        throw new MissingCostError();
    };
    const outcome = await runLoop(makeInput({ fixtures: [fixture(1), fixture(2)], generate }));
    expect(outcome).toMatchObject({ done: 0, errors: 0, stopped: "missing-cost" });
});

test("results lines hold no answers; answers go to their own file per fixture", async () => {
    const input = makeInput({ fixtures: [fixture(1)] });
    await runLoop(input);
    expect(fs.readFileSync(input.resultsFile, "utf8")).not.toContain(MARKER);
    const files = fs.readdirSync(input.answersDir);
    expect(files).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(input.answersDir, files[0]!), "utf8"))).toEqual({
        baseline: `answer ${MARKER}`,
        candidate: `answer ${MARKER}`,
    });
});

test("the progress log and the final summary contain no fixture content", async () => {
    const logged: string[] = [];
    const input = makeInput({ fixtures: [fixture(1), fixture(2)], log: (l) => logged.push(l) });
    await runLoop(input);
    const summary = formatSummary(tally("retrieval", readResultLines(input.resultsFile)));
    const printed = [...logged, summary].join("\n");
    expect(printed).not.toContain(MARKER);
    expect(printed).toContain("n=2");
});

describe("costFromHeaders", () => {
    test("reads the header from a plain object or Headers", () => {
        expect(costFromHeaders({ "x-litellm-response-cost": "0.0123" })).toBeCloseTo(0.0123);
        expect(costFromHeaders(new Headers({ "x-litellm-response-cost": "0.5" }))).toBe(0.5);
    });
    test("a missing or unusable header throws", () => {
        expect(() => costFromHeaders({})).toThrow(MissingCostError);
        expect(() => costFromHeaders(undefined)).toThrow(MissingCostError);
        expect(() => costFromHeaders({ "x-litellm-response-cost": "abc" })).toThrow(MissingCostError);
    });
});
