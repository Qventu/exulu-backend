import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Arm, ArmRequest } from "./arms";
import { createBudget } from "./budget";
import type { Fixture } from "./fixture";
import { assignSides, swapSides } from "./judge";
import { formatSummary, passes } from "./report";
import {
    GatewayBudgetExhausted,
    BudgetStop,
    DEFAULT_ESTIMATE_EUR,
    MAX_CONSECUTIVE_ERRORS,
    MissingCostError,
    createCaller,
    isRateLimitError,
    isTimeoutError,
    costFromHeaders,
    readResultLines,
    readSwappedFile,
    runLoop,
    swappedFileFor,
    summarizeResults,
    type Generate,
    type Generated,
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

test("after the first call the estimate is the average of the recent calls times 1.5", async () => {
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
    expect(calls).toBe(12); // per fixture: two answers and the judge in both orders
    expect(overlap).toBe(false);
});

test("a failing call is recorded as an error line and the loop continues; 5 errors in a row stop it", async () => {
    let n = 0;
    // Fixture 1 fails on its first call, fixture 2 succeeds.
    const generate: Generate = async () => {
        n += 1;
        if (n === 1) throw new Error("gateway exploded");
        return { text: "a", costUsd: 0.01 };
    };
    const input = makeInput({ fixtures: [fixture(1), fixture(2)], generate });
    const outcome = await runLoop(input);
    expect(outcome).toMatchObject({ done: 1, errors: 1, stopped: "complete" });
    const lines = fs.readFileSync(input.resultsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ id: fixture(1).id, error: "gateway exploded" });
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
        // The second call reserves 1.5 times the average cost so far, on top of the first call's actual cost.
        expect(seen[1]).toBeCloseTo(0.092 + 0.092 * 1.5, 10);
    });

    test("a throw after the gateway billed (5xx) leaves the reservation booked", async () => {
        const input = makeInput({
            fixtures: [fixture(1)],
            generate: async () => {
                throw new Error("502 bad gateway");
            },
        });
        await runLoop(input);
        expect(input.budget.spentEur()).toBe(0.5);
    });

    test("a successful call is reconciled from the estimate to the actual cost", async () => {
        const input = makeInput({ fixtures: [fixture(1)] }); // 0.1 + 0.1 + 0.01 + 0.01 USD
        await runLoop(input);
        expect(input.budget.spentEur()).toBeCloseTo(0.22 * 0.92, 10);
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
        expect(passes({ set: "s", n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, errors: 0, candidateIdentifierLoss: 1, baselineIdentifierLoss: 0, bothIdentifierLoss: 0, singleOrder: 0, orderDisagreements: 0, notRun: 0 }).ok).toBe(true);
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

describe("both judging orders", () => {
    const byArm: Generate = async (request) => ({ text: request.system === "today" ? "BASELINE-ANSWER" : "CANDIDATE-ANSWER", costUsd: 0.1 });

    test("the judge is called twice per fixture, the second time with the answers in the other places, and both calls are budgeted", async () => {
        const prompts: string[] = [];
        const judge: Judge = async (prompt) => {
            prompts.push(prompt);
            return { text: "A", costUsd: 0.01, usage: { inputTokens: 1, outputTokens: 1 } };
        };
        const input = makeInput({ fixtures: [fixture(1)], generate: byArm, judge });
        await runLoop(input);
        expect(prompts).toHaveLength(2);
        const sides = assignSides(fixture(1).id);
        const text = { baseline: "BASELINE-ANSWER", candidate: "CANDIDATE-ANSWER" };
        const slot = (prompt: string, label: "a" | "b") => prompt.split(`<answer_${label}>\n`)[1]!.split(`\n</answer_${label}>`)[0];
        expect([slot(prompts[0]!, "a"), slot(prompts[0]!, "b")]).toEqual([text[sides.a], text[sides.b]]);
        const swapped = swapSides(sides);
        expect([slot(prompts[1]!, "a"), slot(prompts[1]!, "b")]).toEqual([text[swapped.a], text[swapped.b]]);
        expect(slot(prompts[1]!, "a")).toBe(slot(prompts[0]!, "b"));

        // "A" always: the first order picks sides.a, the swapped order picks sides.b.
        const [line] = readResultLines(input.resultsFile);
        expect(line).toMatchObject({ verdict: sides.a, verdictSwapped: sides.b });
        expect(line!.costEur.judgeSwapped).toBeCloseTo(0.01 * 0.92, 10);
        expect(line!.costEur.total).toBeCloseTo(line!.costEur.baseline + line!.costEur.candidate + line!.costEur.judge + line!.costEur.judgeSwapped, 10);
        expect(line!.usage.judgeSwapped).toEqual({ inputTokens: 1, outputTokens: 1 });
        expect(input.budget.spentEur()).toBeCloseTo(line!.costEur.total, 10);
    });

    test("the cap holds with unevenly priced calls: the run stops before an answer whose reservation no longer fits", async () => {
        // Answers cost 0.4 EUR, judge calls 0.01. Fixture 1: 0.5 + 0.6 reserved for the answers, the judge
        // reserves the default 0.5, then 0.015: 0.81 spent. Fixture 2: the first answer reserves 0.6 (1.41 <= 1.5),
        // the second would reach 1.81 > 1.5, so the run stops before it and writes no line for fixture 2.
        const budget = createBudget(path.join(dir, "budget.json"), 1.5);
        const generate = jest.fn<ReturnType<Generate>, Parameters<Generate>>(async () => ({ text: "a", costUsd: 0.4 / 0.92 }));
        const judge = jest.fn<ReturnType<Judge>, Parameters<Judge>>(async () => ({ text: "TIE", costUsd: 0.01 / 0.92 }));
        const input = makeInput({ fixtures: [fixture(1), fixture(2)], budget, generate, judge });
        const outcome = await runLoop(input);
        expect(outcome).toMatchObject({ done: 1, stopped: "budget" });
        expect(generate).toHaveBeenCalledTimes(3);
        expect(judge).toHaveBeenCalledTimes(2);
        expect(readResultLines(input.resultsFile)).toHaveLength(1);
        expect(budget.spentEur()).toBeLessThanOrEqual(1.5);
    });

    test("an unparseable reply to the swapped call is an error line", async () => {
        let n = 0;
        const judge: Judge = async () => ({ text: (n += 1) === 1 ? "TIE" : "maybe", costUsd: 0.01 });
        const input = makeInput({ fixtures: [fixture(1)], judge });
        expect(await runLoop(input)).toMatchObject({ done: 0, errors: 1 });
        expect(readResultLines(input.resultsFile)).toEqual([]);
    });

    test("a run's own lines tally with the combined verdict and no single-order fixture", async () => {
        const input = makeInput({ fixtures: [fixture(1), fixture(2)], generate: byArm, judge: async () => ({ text: "A", costUsd: 0.01 }) });
        await runLoop(input);
        // "A" in both orders always picks the side shown first, so the two orders disagree on every pair.
        expect(summarizeResults("retrieval", input.resultsFile, input.fixtures.map((f) => f.id))).toMatchObject({
            n: 2, ties: 2, orderDisagreements: 2, singleOrder: 0,
        });
    });
});

describe("the sidecar of swapped verdicts", () => {
    const oldLine = (id: string, verdict: string) => ({
        id, set: "retrieval", fixtureModel: "m", usedModel: "m", verdict, sides: { a: "baseline", b: "candidate" },
        citations: { ok: true, missing: [] },
        identifiers: { candidateLoss: { ok: true, missing: [] }, baselineLoss: { ok: true, missing: [] } },
        costEur: { baseline: 1, candidate: 1, judge: 1, total: 3 }, usage: {},
    });
    const write = (file: string, lines: object[]) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    };

    test("an old line without a swapped verdict is singleOrder; the sidecar completes it", () => {
        const file = path.join(dir, "results", "old.jsonl");
        write(file, [oldLine("a", "baseline"), oldLine("b", "baseline"), oldLine("c", "tie")]);
        const ids = ["a", "b", "c"];
        expect(summarizeResults("retrieval", file, ids)).toMatchObject({ n: 0, singleOrder: 3, baselineWins: 0, ties: 0 });

        write(swappedFileFor(file), [
            { id: "a", verdictSwapped: "baseline", costEur: 0.1 },
            { id: "b", verdictSwapped: "candidate", costEur: 0.1 },
        ]);
        expect(summarizeResults("retrieval", file, ids)).toMatchObject({ n: 2, baselineWins: 1, ties: 1, orderDisagreements: 1, singleOrder: 1 });
    });

    test("a line's own swapped verdict wins over the sidecar, a torn or invalid sidecar line is ignored, the last entry of an id wins", () => {
        const file = path.join(dir, "results", "mixed.jsonl");
        write(file, [{ ...oldLine("a", "baseline"), verdictSwapped: "baseline" }]);
        write(swappedFileFor(file), [{ id: "a", verdictSwapped: "candidate", costEur: 1 }]);
        expect(summarizeResults("retrieval", file, ["a"])).toMatchObject({ baselineWins: 1, orderDisagreements: 0 });

        const sidecar = swappedFileFor(file);
        fs.writeFileSync(sidecar, [JSON.stringify({ id: "x", verdictSwapped: "tie" }), JSON.stringify({ id: "x", verdictSwapped: "candidate" }), JSON.stringify({ id: "y", verdictSwapped: "bogus" }), '{"id":"z","verd'].join("\n"));
        expect([...readSwappedFile(sidecar)]).toEqual([["x", "candidate"]]);
        expect(readSwappedFile(path.join(dir, "missing.swapped.jsonl")).size).toBe(0);
        expect(swappedFileFor("/r/run.jsonl")).toBe("/r/run.swapped.jsonl");
    });
});

describe("--reuse-baseline-from", () => {
    test("no baseline call is made, its cost is 0 and the stored text is the baseline answer", async () => {
        const generate = jest.fn<ReturnType<Generate>, Parameters<Generate>>(async () => ({ text: "fresh candidate", costUsd: 0.1, usage: { inputTokens: 1 } }));
        const input = makeInput({ fixtures: [fixture(1)], generate, storedBaseline: () => "stored baseline" });
        await runLoop(input);
        expect(generate).toHaveBeenCalledTimes(1);
        expect(generate.mock.calls[0]![0].system).toBe("stage1");
        const [line] = readResultLines(input.resultsFile);
        expect(line!.costEur.baseline).toBe(0);
        expect(line!.usage.baseline).toBeUndefined();
        expect(JSON.parse(fs.readFileSync(path.join(input.answersDir, fs.readdirSync(input.answersDir)[0]!), "utf8"))).toEqual({ baseline: "stored baseline", candidate: "fresh candidate" });
        // The judge calls are still reserved and paid.
        expect(line!.costEur.total).toBeCloseTo(0.1 * 0.92 + 2 * 0.01 * 0.92, 10);
    });

    test("a fixture without a stored answer is an error line, not a silent skip, and the loop goes on", async () => {
        const generate = jest.fn<ReturnType<Generate>, Parameters<Generate>>(async () => ({ text: "c", costUsd: 0.1 }));
        const input = makeInput({ fixtures: [fixture(1), fixture(2)], generate, storedBaseline: (f) => (f.id === fixture(1).id ? undefined : "stored") });
        const outcome = await runLoop(input);
        expect(outcome).toMatchObject({ done: 1, errors: 1, stopped: "complete" });
        const lines = fs.readFileSync(input.resultsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
        expect(lines[0]).toMatchObject({ id: fixture(1).id, error: expect.stringContaining("No stored baseline answer") });
        expect(generate).toHaveBeenCalledTimes(1);
        expect(summarizeResults("retrieval", input.resultsFile, input.fixtures.map((f) => f.id))).toMatchObject({ n: 1, errors: 1 });
    });
});

describe("the A/A control (the same layout on both sides)", () => {
    test("both arms may be the same; a baseline answer's citations are found in the identical candidate request", async () => {
        const same = arm("today");
        const generate: Generate = async (request) => ({
            text: `see {item_name: x, chunk_id: ${(request.messages[0] as { content: string }).content.split(" ")[1]}} and more`,
            costUsd: 0.1,
        });
        const input = makeInput({ fixtures: [fixture(1)], baseline: same, candidate: same, generate });
        expect(await runLoop(input)).toMatchObject({ done: 1, errors: 0 });
        const [line] = readResultLines(input.resultsFile);
        expect(line!.citations).toEqual({ ok: true, missing: [] });
        expect(line!.identifiers.candidateLoss.ok).toBe(true);
    });
});

describe("spend accounting of the caller", () => {
    const apiError = (message: string, statusCode?: number) => Object.assign(new Error(message), statusCode === undefined ? {} : { statusCode });
    const ok = (costUsd: number): Generated => ({ text: "a", costUsd });
    const newBudget = (cap = 100) => createBudget(path.join(dir, "caller-budget.json"), cap);

    test("a 429 releases its reservation, by status code or by the gateway's text; other failures keep it", async () => {
        for (const error of [
            apiError("Too many requests", 429),
            apiError("litellm.RateLimitError: quota"),
            apiError("RESOURCE_EXHAUSTED: Quota exceeded"),
            Object.assign(new Error("Failed after 3 attempts"), { lastError: apiError("x", 429) }),
        ]) {
            const budget = newBudget();
            await expect(createCaller(budget, 1)("answer", async () => { throw error; })).rejects.toBe(error);
            expect(budget.spentEur()).toBe(0);
        }
        const budget = newBudget();
        await expect(createCaller(budget, 1)("answer", async () => { throw apiError("Bad gateway", 502); })).rejects.toThrow("Bad gateway");
        expect(budget.spentEur()).toBe(DEFAULT_ESTIMATE_EUR);
        expect(isRateLimitError(new Error("fine"))).toBe(false);
    });

    test("the reservation is the larger of 1.5 x the mean and the largest cost of the last 10; an expensive call ages out of the window", async () => {
        const budget = newBudget();
        const call = createCaller(budget, 1);
        const reserved: number[] = [];
        const next = (cost: number) => call("answer", async () => (reserved.push(budget.spentEur()), ok(cost)));
        const before = () => budget.spentEur();

        await next(0.01); // default estimate booked
        let spent = before();
        await next(5); // reserves 0.015
        expect(reserved[1]! - spent).toBeCloseTo(0.015, 10);
        spent = before();
        await next(0.01); // the largest cost (5) beats 1.5 x the mean (3.76)
        expect(reserved[2]! - spent).toBeCloseTo(5, 10);
        // Ten cheap calls push the expensive one out of the window.
        for (let i = 0; i < 10; i++) await next(0.01);
        spent = before();
        await next(0.01);
        expect(reserved[reserved.length - 1]! - spent).toBeCloseTo(0.015, 10);
        expect(reserved[0]).toBe(DEFAULT_ESTIMATE_EUR);
    });

    test("a timeout is retried once after the pause; the first reservation stays booked and the retry reserves again", async () => {
        const budget = newBudget();
        const sleeps: number[] = [];
        const call = createCaller(budget, 1, { sleep: async (ms) => void sleeps.push(ms) });
        const seen: number[] = [];
        let n = 0;
        const out = await call("answer", async () => {
            seen.push(budget.spentEur());
            n += 1;
            if (n === 1) throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
            return ok(0.2);
        });
        expect(sleeps).toEqual([30_000]);
        expect(seen).toEqual([DEFAULT_ESTIMATE_EUR, DEFAULT_ESTIMATE_EUR * 2]);
        expect(out.costEur).toBeCloseTo(0.2, 10);
        expect(budget.spentEur()).toBeCloseTo(DEFAULT_ESTIMATE_EUR + 0.2, 10);
    });

    test("a second timeout is not retried again; the text fallback and abort errors count as timeouts", async () => {
        const budget = newBudget();
        const sleep = jest.fn(async () => undefined);
        let n = 0;
        await expect(
            createCaller(budget, 1, { sleep })("answer", async () => {
                n += 1;
                throw new Error("litellm.Timeout: Connection timed out");
            }),
        ).rejects.toThrow("Timeout");
        expect(n).toBe(2);
        expect(sleep).toHaveBeenCalledTimes(1);
        expect(budget.spentEur()).toBe(DEFAULT_ESTIMATE_EUR * 2);
        expect(isTimeoutError(Object.assign(new Error("x"), { name: "AbortError" }))).toBe(true);
        expect(isTimeoutError(new Error("502 bad gateway"))).toBe(false);
    });

    test("a retry that the budget cannot cover stops with the budget reason", async () => {
        const budget = newBudget(0.6);
        const call = createCaller(budget, 1, { sleep: async () => undefined });
        await expect(call("answer", async () => { throw new Error("Timeout"); })).rejects.toThrow(BudgetStop);
        expect(budget.spentEur()).toBe(DEFAULT_ESTIMATE_EUR);
    });

    test("the gateway's exhausted budget stops the run at once, without a further reservation", async () => {
        const generate = jest.fn<ReturnType<Generate>, Parameters<Generate>>(async () => {
            throw apiError("litellm.BadRequestError: Budget has been exceeded! Current cost: 5, Max budget: 5", 400);
        });
        const input = makeInput({ fixtures: [fixture(1), fixture(2), fixture(3)], generate });
        const logged: string[] = [];
        const outcome = await runLoop({ ...input, log: (l) => logged.push(l) });
        expect(outcome).toMatchObject({ done: 0, errors: 0, stopped: "gateway-budget" });
        expect(generate).toHaveBeenCalledTimes(1);
        expect(input.budget.spentEur()).toBe(0); // refused by the gateway: released
        expect(fs.existsSync(input.resultsFile) ? fs.readFileSync(input.resultsFile, "utf8") : "").toBe("");
        expect(logged.join("\n")).toContain("Budget has been exceeded");
        expect(new GatewayBudgetExhausted().name).toBe("GatewayBudgetExhausted");
    });

    test("runLoop passes its injected pause to the caller", async () => {
        const sleep = jest.fn(async () => undefined);
        let n = 0;
        const generate: Generate = async () => {
            n += 1;
            if (n === 1) throw new Error("Timeout");
            return ok(0.1);
        };
        const outcome = await runLoop(makeInput({ fixtures: [fixture(1)], generate, sleep }));
        expect(outcome).toMatchObject({ done: 1, errors: 0 });
        expect(sleep).toHaveBeenCalledWith(30_000);
    });
});

describe("reservations per call kind", () => {
    const newBudget = (cap = 100) => createBudget(path.join(dir, "kind-budget.json"), cap);
    const ok = (costUsd: number): Generated => ({ text: "a", costUsd });
    const apiError = (message: string, statusCode?: number) => Object.assign(new Error(message), statusCode === undefined ? {} : { statusCode });

    test("judge costs never lower an answer reservation: default before an answer cost exists, at least the largest answer cost after", async () => {
        const budget = newBudget();
        const call = createCaller(budget, 1);
        const booked: Record<string, number> = {};
        const spy = (label: string, cost: number) => async () => {
            booked[label] = budget.spentEur();
            return ok(cost);
        };
        for (let i = 0; i < 10; i++) await call("judge", async () => ok(0.01));
        let before = budget.spentEur();
        await call("answer", spy("first", 0.5));
        expect(booked.first! - before).toBe(DEFAULT_ESTIMATE_EUR);
        for (let i = 0; i < 10; i++) await call("judge", async () => ok(0.01));
        before = budget.spentEur();
        await call("answer", spy("second", 0.5));
        expect(booked.second! - before).toBeGreaterThanOrEqual(0.5);
        expect(booked.second! - before).toBeCloseTo(0.75, 10); // 1.5 x the mean
    });

    test("the largest cost of the window wins over 1.5 x the mean when the costs are uneven", async () => {
        const budget = newBudget();
        const call = createCaller(budget, 1);
        for (const cost of [0.01, 0.01, 0.01, 0.01, 0.4]) await call("answer", async () => ok(cost)); // mean 0.088 x 1.5 = 0.132 < 0.4
        const before = budget.spentEur();
        let during = 0;
        await call("answer", async () => ((during = budget.spentEur()), ok(0.01)));
        expect(during - before).toBeCloseTo(0.4, 10);
    });

    test("judge reservations stay near judge costs after expensive answers", async () => {
        const budget = newBudget(1.5);
        const call = createCaller(budget, 1);
        await call("judge", async () => ok(0.01));
        await call("answer", async () => ok(0.5));
        await call("answer", async () => ok(0.1)); // spent now 0.61
        budget.add(0.8); // 0.09 left
        let during = 0;
        await call("judge", async () => ((during = budget.spentEur()), ok(0.01)));
        expect(during).toBeCloseTo(1.41 + 0.015, 10);
        // ... while an answer no longer fits under the same remaining budget.
        await expect(call("answer", async () => ok(0.1))).rejects.toThrow(BudgetStop);
    });

    test("the gateway-budget error releases its reservation", async () => {
        const budget = newBudget();
        budget.add(0.2);
        await expect(createCaller(budget, 1)("answer", async () => { throw apiError("Budget has been exceeded! Current cost: 5", 400); })).rejects.toBeInstanceOf(GatewayBudgetExhausted);
        expect(budget.spentEur()).toBeCloseTo(0.2, 10);
    });

    test("a timeout retry that gets a 429 is released and surfaces as the error; one that gets the gateway-budget error stops", async () => {
        const timeout = () => Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
        const sleep = async () => undefined;
        let budget = newBudget();
        let n = 0;
        await expect(
            createCaller(budget, 1, { sleep })("answer", async () => {
                n += 1;
                throw n === 1 ? timeout() : apiError("Too many requests", 429);
            }),
        ).rejects.toThrow("Too many requests");
        expect(n).toBe(2);
        expect(budget.spentEur()).toBe(DEFAULT_ESTIMATE_EUR); // the first attempt stays booked, the retry is released

        fs.rmSync(path.join(dir, "kind-budget.json"));
        budget = newBudget();
        n = 0;
        await expect(
            createCaller(budget, 1, { sleep })("judge", async () => {
                n += 1;
                throw n === 1 ? timeout() : apiError("Budget has been exceeded!", 400);
            }),
        ).rejects.toBeInstanceOf(GatewayBudgetExhausted);
        expect(budget.spentEur()).toBe(DEFAULT_ESTIMATE_EUR);
    });
});
