import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Arm, ArmRequest } from "./arms";
import { createBudget } from "./budget";
import type { Fixture } from "./fixture";
import { formatSummary, passes } from "./report";
import {
    MAX_CONSECUTIVE_ERRORS,
    MissingCostError,
    costFromHeaders,
    readResultLines,
    runLoop,
    summarizeResults,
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
    const input = makeInput({ fixtures: [fixture(1), fixture(2)], generate });
    const outcome = await runLoop(input);
    expect(outcome).toMatchObject({ done: 0, errors: 0, stopped: "missing-cost" });
    // The call may have been billed: its reservation stays booked.
    expect(input.budget.spentEur()).toBe(0.5);
});

test("a cost of exactly 0 stops the run like a missing header, with the reservation kept", async () => {
    const input = makeInput({ fixtures: [fixture(1)], generate: async () => ({ text: "a", costUsd: 0 }) });
    const outcome = await runLoop(input);
    expect(outcome).toMatchObject({ done: 0, stopped: "missing-cost" });
    expect(input.budget.spentEur()).toBe(0.5);
    expect(() => costFromHeaders({ "x-litellm-response-cost": "0" })).toThrow(MissingCostError);
});

describe("crash window: spend is booked before the call", () => {
    test("while a call is in flight the budget file already holds the estimate", async () => {
        const budgetFile = path.join(dir, "budget.json");
        const seen: number[] = [];
        const generate: Generate = async () => {
            seen.push(createBudget(budgetFile, 100).spentEur()); // what a killed process would leave behind
            return { text: "a", costUsd: 0.1 };
        };
        await runLoop(makeInput({ fixtures: [fixture(1)], generate }));
        expect(seen[0]).toBe(0.5);
        // The second call reserves the largest cost seen so far, on top of the first call's actual cost.
        expect(seen[1]).toBeCloseTo(0.092 + 0.092, 10);
    });

    test("a throw after the gateway billed (timeout, 5xx) leaves the reservation booked", async () => {
        const input = makeInput({
            fixtures: [fixture(1)],
            generate: async () => {
                throw new Error("504 gateway timeout");
            },
        });
        await runLoop(input);
        expect(input.budget.spentEur()).toBe(0.5);
    });

    test("a successful call is reconciled from the estimate to the actual cost", async () => {
        const input = makeInput({ fixtures: [fixture(1)] }); // 0.1 + 0.1 + 0.01 USD
        await runLoop(input);
        expect(input.budget.spentEur()).toBeCloseTo(0.21 * 0.92, 10);
    });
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
    const summary = formatSummary(summarizeResults("retrieval", input.resultsFile, input.fixtures.map((f) => f.id)));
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

describe("summarizeResults", () => {
    test("an errored fixture shows as unresolved and makes the verdict fail", async () => {
        let n = 0;
        const generate: Generate = async () => {
            n += 1;
            if (n === 1) throw new Error("400 request too large");
            return { text: "a", costUsd: 0.01 };
        };
        const input = makeInput({ fixtures: [fixture(1), fixture(2)], generate });
        await runLoop(input);
        const ids = input.fixtures.map((f) => f.id);
        const result = summarizeResults("retrieval", input.resultsFile, ids);
        expect(result).toMatchObject({ n: 1, errors: 1 });
        expect(formatSummary(result)).toContain("unresolved errors 1");
        // A resumed run that resolves the fixture clears the error.
        await runLoop(input);
        expect(summarizeResults("retrieval", input.resultsFile, ids)).toMatchObject({ n: 2, errors: 0 });
    });

    test("lines of fixtures outside the current list do not count", async () => {
        const input = makeInput({ fixtures: [fixture(1), fixture(2)] });
        await runLoop(input);
        expect(summarizeResults("retrieval", input.resultsFile, [fixture(1).id]).n).toBe(1);
    });

    test("identifiers are checked both ways and recorded per side", async () => {
        const generate: Generate = async (request) => ({ text: request.system === "today" ? "Use FST-2XT here" : "Use the controller", costUsd: 0.01 });
        const input = makeInput({ fixtures: [fixture(1)], generate });
        await runLoop(input);
        const [line] = readResultLines(input.resultsFile);
        expect(line!.identifiers.candidateLoss).toEqual({ ok: false, missing: ["FST-2XT"] });
        expect(line!.identifiers.baselineLoss.ok).toBe(true);
        expect(summarizeResults("retrieval", input.resultsFile, [fixture(1).id])).toMatchObject({ candidateIdentifierLoss: 1, baselineIdentifierLoss: 0 });
        expect(passes({ set: "s", n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, errors: 0, candidateIdentifierLoss: 1, baselineIdentifierLoss: 0 }).ok).toBe(true);
    });
});

test("answers are generated with the mapped model and the results line records both names", async () => {
    const generate = jest.fn<ReturnType<Generate>, Parameters<Generate>>(async () => ({ text: "a", costUsd: 0.1 }));
    const judge = jest.fn<ReturnType<Judge>, Parameters<Judge>>(async () => ({ text: "TIE", costUsd: 0.01 }));
    const input = makeInput({ fixtures: [fixture(1)], generate, judge, modelMap: { exact: new Map([["model-x", "gateway-y"]]) } });
    await runLoop(input);
    expect(generate.mock.calls.map((c) => c[1])).toEqual(["gateway-y", "gateway-y"]);
    expect(judge.mock.calls[0]![1]).toBe("judge-model"); // the judge is never mapped
    expect(readResultLines(input.resultsFile)[0]).toMatchObject({ fixtureModel: "model-x", usedModel: "gateway-y" });
});

test("without a map the fixture model is used and recorded twice", async () => {
    const input = makeInput({ fixtures: [fixture(1)] });
    await runLoop(input);
    expect(readResultLines(input.resultsFile)[0]).toMatchObject({ fixtureModel: "model-x", usedModel: "model-x" });
});
