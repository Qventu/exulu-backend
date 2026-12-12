import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBudget } from "./budget";
import type { Fixture } from "./fixture";
import { assignSides, swapSides } from "./judge";
import { pendingRejudges, runRejudge, type RejudgeInput } from "./rejudge-loop";
import { MAX_CONSECUTIVE_ERRORS, MissingCostError, readResultLines, readSwappedFile, safeName, summarizeResults, swappedFileFor, type Judge } from "./run-loop";

const MARKER = "SECRET-CUSTOMER-MARKER-5512";

const fixture = (n: number): Fixture => ({
    id: `inst:s${n}:m${n}`,
    set: "retrieval",
    instance: "inst",
    agent: { id: "a", name: "A", instructions: "I" },
    model: "model-x",
    askedAt: "2026-11-03T14:00:00.000Z",
    history: [],
    userMessage: { id: `u${n}`, role: "user", parts: [{ type: "text", text: `Question ${n} ${MARKER}` }] },
    turnToolParts: [],
    recordedAnswer: "r",
});

const resultLine = (f: Fixture, extra: object = {}) => ({
    id: f.id, set: f.set, fixtureModel: "m", usedModel: "m", verdict: "baseline", sides: assignSides(f.id),
    citations: { ok: true, missing: [] },
    identifiers: { candidateLoss: { ok: true, missing: [] }, baselineLoss: { ok: true, missing: [] } },
    costEur: { baseline: 1, candidate: 1, judge: 1, total: 3 }, usage: {}, ...extra,
});

let dir: string;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-rejudge-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const setup = (fixtures: Fixture[], lines: object[], over: Partial<RejudgeInput> = {}): RejudgeInput => {
    const resultsFile = path.join(dir, "results", "run.jsonl");
    const answersDir = path.join(dir, "results", "run", "answers");
    fs.mkdirSync(answersDir, { recursive: true });
    fs.writeFileSync(resultsFile, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    for (const f of fixtures) fs.writeFileSync(path.join(answersDir, `${safeName(f.id)}.json`), JSON.stringify({ baseline: `BASE-${f.id}`, candidate: `CAND-${f.id}` }));
    return {
        resultsFile, answersDir, fixtures, budget: createBudget(path.join(dir, "budget.json"), 100), judge: async () => ({ text: "TIE", costUsd: 0.01 }), judgeModel: "judge-model", usdEur: 0.92, ...over,
    };
};

test("each pending line is judged once with the stored answers in the swapped places, and the verdict goes to the sidecar", async () => {
    const f = fixture(1);
    const prompts: string[] = [];
    const judge: Judge = async (prompt, model) => {
        prompts.push(`${model}|${prompt}`);
        return { text: "A", costUsd: 0.01 };
    };
    const input = setup([f], [resultLine(f)], { judge });
    expect(await runRejudge(input)).toMatchObject({ done: 1, skipped: 0, errors: 0, stopped: "complete" });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("judge-model|");
    const swapped = swapSides(assignSides(f.id));
    const text = { baseline: `BASE-${f.id}`, candidate: `CAND-${f.id}` };
    expect(prompts[0]).toContain(`<answer_a>\n${text[swapped.a]}\n</answer_a>`);
    expect(prompts[0]).toContain(`<answer_b>\n${text[swapped.b]}\n</answer_b>`);
    expect(prompts[0]).toContain(`Question 1 ${MARKER}`);

    const sidecar = fs.readFileSync(swappedFileFor(input.resultsFile), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(sidecar).toEqual([{ id: f.id, verdictSwapped: swapped.a, costEur: 0.01 * 0.92 }]);
    expect(input.budget.spentEur()).toBeCloseTo(0.01 * 0.92, 10);
    // The results file itself is untouched.
    expect(readResultLines(input.resultsFile)[0]!.verdictSwapped).toBeUndefined();
    expect(summarizeResults("retrieval", input.resultsFile, [f.id])).toMatchObject({ n: 1, singleOrder: 0 });
});

test("resumable: lines with a swapped verdict (own or sidecar) are skipped", async () => {
    const [f1, f2, f3] = [fixture(1), fixture(2), fixture(3)] as [Fixture, Fixture, Fixture];
    const input = setup([f1, f2, f3], [resultLine(f1, { verdictSwapped: "tie" }), resultLine(f2), resultLine(f3)]);
    fs.writeFileSync(swappedFileFor(input.resultsFile), JSON.stringify({ id: f2.id, verdictSwapped: "tie", costEur: 0.1 }) + "\n");
    expect(pendingRejudges(input.resultsFile).map((l) => l.id)).toEqual([f3.id]);
    const judge = jest.fn<ReturnType<Judge>, Parameters<Judge>>(async () => ({ text: "TIE", costUsd: 0.01 }));
    expect(await runRejudge({ ...input, judge })).toMatchObject({ done: 1, skipped: 2 });
    expect(judge).toHaveBeenCalledTimes(1);
    expect([...readSwappedFile(swappedFileFor(input.resultsFile)).keys()].sort()).toEqual([f2.id, f3.id].sort());
    expect(await runRejudge({ ...input, judge })).toMatchObject({ done: 0, skipped: 3 });
    expect(judge).toHaveBeenCalledTimes(1);
});

test("the budget is reserved before the call and a stop writes nothing", async () => {
    const f = fixture(1);
    const input = setup([f], [resultLine(f)]);
    input.budget.add(99.8); // 0.2 left, the estimate is 0.5
    const judge = jest.fn<ReturnType<Judge>, Parameters<Judge>>();
    expect(await runRejudge({ ...input, judge })).toMatchObject({ done: 0, stopped: "budget" });
    expect(judge).not.toHaveBeenCalled();

    const seen: number[] = [];
    const fresh = setup([f], [resultLine(f)], { budget: createBudget(path.join(dir, "budget2.json"), 100) });
    await runRejudge({ ...fresh, judge: async () => (seen.push(fresh.budget.spentEur()), { text: "TIE", costUsd: 0.1 }) });
    expect(seen[0]).toBe(0.5); // booked while the call is in flight
    expect(fresh.budget.spentEur()).toBeCloseTo(0.092, 10);
});

test("a missing fixture, missing answers or an unusable reply is an error without a sidecar entry; the line stays pending", async () => {
    const [f1, f2, f3] = [fixture(1), fixture(2), fixture(3)] as [Fixture, Fixture, Fixture];
    const input = setup([f1, f2, f3], [resultLine(f1), resultLine(f2), resultLine(f3)], { fixtures: [f1, f2], judge: async () => ({ text: "maybe", costUsd: 0.01 }) });
    fs.rmSync(path.join(input.answersDir, `${safeName(f2.id)}.json`));
    const logged: string[] = [];
    const outcome = await runRejudge({ ...input, log: (l) => logged.push(l) });
    expect(outcome).toMatchObject({ done: 0, errors: 3, stopped: "complete" });
    expect(logged.join("\n")).toContain("No fixture with this id");
    expect(logged.join("\n")).toContain("No stored answers");
    expect(logged.join("\n")).toContain("not A, B or TIE");
    expect(fs.existsSync(swappedFileFor(input.resultsFile))).toBe(false);
    expect(pendingRejudges(input.resultsFile)).toHaveLength(3);
});

test("a corrupt answers file is reported without quoting its content", async () => {
    const f = fixture(1);
    const input = setup([f], [resultLine(f)]);
    fs.writeFileSync(path.join(input.answersDir, `${safeName(f.id)}.json`), `{"baseline": "${MARKER}`);
    const logged: string[] = [];
    await runRejudge({ ...input, log: (l) => logged.push(l) });
    expect(logged.join("\n")).toContain("unreadable");
    expect(logged.join("\n")).not.toContain(MARKER);
});

test("an unusable cost stops the run, and so do 5 errors in a row", async () => {
    const f = fixture(1);
    const input = setup([f], [resultLine(f)], { judge: async () => ({ text: "TIE", costUsd: 0 }) });
    expect(await runRejudge(input)).toMatchObject({ done: 0, stopped: "missing-cost" });
    expect(MissingCostError).toBeDefined();

    const many = Array.from({ length: 8 }, (_, i) => fixture(10 + i));
    const failing = setup(many, many.map((m) => resultLine(m)), { judge: async () => { throw new Error("boom"); }, budget: createBudget(path.join(dir, "b3.json"), 100) });
    expect(await runRejudge(failing)).toMatchObject({ errors: MAX_CONSECUTIVE_ERRORS, stopped: "errors" });
});

test("progress output has ids and verdicts only", async () => {
    const f = fixture(1);
    const logged: string[] = [];
    await runRejudge({ ...setup([f], [resultLine(f)]), log: (l) => logged.push(l) });
    expect(logged.join("\n")).not.toContain(MARKER);
});

test("the rejudge loop shares the 429 release, the timeout retry and the gateway-budget stop", async () => {
    const f = fixture(1);
    const input = setup([f], [resultLine(f)]);
    let n = 0;
    const sleep = jest.fn(async () => undefined);
    const judge: Judge = async () => {
        n += 1;
        if (n === 1) throw Object.assign(new Error("Too many requests"), { statusCode: 429 });
        if (n === 2) throw new Error("Timeout");
        return { text: "TIE", costUsd: 0.1 };
    };
    // 429 on the first line attempt: error, reservation released.
    expect(await runRejudge({ ...input, judge, sleep })).toMatchObject({ done: 0, errors: 1, stopped: "complete" });
    expect(input.budget.spentEur()).toBe(0);
    // Next run: timeout, 30 s pause, retry succeeds.
    expect(await runRejudge({ ...input, judge, sleep })).toMatchObject({ done: 1, errors: 0 });
    expect(sleep).toHaveBeenCalledWith(30_000);

    const g = fixture(2);
    const exhausted = setup([g], [resultLine(g)], {
        judge: async () => { throw new Error("Budget has been exceeded! Current cost: 5"); },
        budget: createBudget(path.join(dir, "b4.json"), 100),
    });
    expect(await runRejudge(exhausted)).toMatchObject({ done: 0, errors: 0, stopped: "gateway-budget" });
});
