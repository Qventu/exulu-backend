// The sequential replay loop, with the model calls injected. run.ts wires the real gateway.
// Everything that decides what happens (order, resume, budget, error handling, the line that
// is written) lives here so it can be tested without a model.
import fs from "node:fs";
import path from "node:path";
import type { UIMessage } from "ai";
import type { Arm, ArmRequest } from "./arms";
import type { Budget } from "./budget";
import { citationCheck, identifierCheck } from "./checks";
import type { Fixture } from "./fixture";
import { answerText } from "./fixture";
import { assignSides, buildJudgePrompt, parseVerdict, type Verdict } from "./judge";

export type Usage = { inputTokens?: number; outputTokens?: number };
export type Generated = { text: string; costUsd: number; usage?: Usage };
export type Generate = (request: ArmRequest, model: string) => Promise<Generated>;
export type Judge = (prompt: string, model: string) => Promise<Generated>;

/** Largest single-call cost estimate used before any call has been made. */
export const DEFAULT_ESTIMATE_EUR = 0.5;
export const MAX_CONSECUTIVE_ERRORS = 5;
export const DEFAULT_USD_EUR = 0.92;

/** The gateway answered without a cost header: nothing can be accounted, so the run stops. */
export class MissingCostError extends Error {
    constructor() {
        super("The response has no x-litellm-response-cost header: refusing to guess the cost, stopping.");
        this.name = "MissingCostError";
    }
}

/** USD cost from the response headers of one call (`x-litellm-response-cost`). */
export function costFromHeaders(headers: Record<string, string> | Headers | undefined): number {
    const raw = headers instanceof Headers ? headers.get("x-litellm-response-cost") : headers?.["x-litellm-response-cost"];
    const cost = raw === undefined || raw === null || raw === "" ? NaN : Number(raw);
    if (!Number.isFinite(cost) || cost < 0) throw new MissingCostError();
    return cost;
}

export type ResultLine = {
    id: string;
    set: string;
    verdict: Verdict;
    sides: { a: "baseline" | "candidate"; b: "baseline" | "candidate" };
    citations: { ok: boolean; missing: string[] };
    identifiers: { ok: boolean; missing: string[] };
    checksOk: boolean;
    costEur: { baseline: number; candidate: number; judge: number; total: number };
    usage: { baseline?: Usage; candidate?: Usage; judge?: Usage };
};
export type ErrorLine = { id: string; set: string; error: string };

const isJudged = (line: unknown): line is ResultLine => !!line && typeof line === "object" && "verdict" in line;

/** The judged lines of a results file (error lines and unreadable lines are not results). */
export function readResultLines(file: string): ResultLine[] {
    if (!fs.existsSync(file)) return [];
    const out: ResultLine[] = [];
    for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
        if (!raw.trim()) continue;
        try {
            const parsed: unknown = JSON.parse(raw);
            if (isJudged(parsed)) out.push(parsed);
        } catch {
            // A torn last line from an interrupted run: that fixture is simply redone.
        }
    }
    return out;
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");
const userText = (message: UIMessage): string => answerText(message);

export type StopReason = "complete" | "budget" | "errors" | "missing-cost";

export type LoopInput = {
    fixtures: Fixture[];
    baseline: Arm;
    candidate: Arm;
    resultsFile: string;
    answersDir: string;
    budget: Budget;
    generate: Generate;
    judge: Judge;
    judgeModel: string;
    usdEur: number;
    /** Progress output: ids and counts only, never fixture content. */
    log?: (line: string) => void;
};

export type LoopOutcome = { done: number; skipped: number; errors: number; stopped: StopReason };

export async function runLoop(input: LoopInput): Promise<LoopOutcome> {
    const { fixtures, resultsFile, answersDir, budget, usdEur } = input;
    const log = input.log ?? (() => undefined);
    fs.mkdirSync(path.dirname(resultsFile), { recursive: true });
    fs.mkdirSync(answersDir, { recursive: true });
    const already = new Set(readResultLines(resultsFile).map((l) => l.id));

    let largestCallEur = 0;
    let done = 0;
    let skipped = 0;
    let errors = 0;
    let consecutiveErrors = 0;

    class BudgetStop extends Error {}

    /** One call: budget check first, cost recorded right after. */
    const call = async (fn: () => Promise<Generated>): Promise<{ result: Generated; costEur: number }> => {
        if (!budget.canSpend(largestCallEur || DEFAULT_ESTIMATE_EUR)) throw new BudgetStop();
        const result = await fn();
        const costEur = result.costUsd * usdEur;
        budget.add(costEur);
        largestCallEur = Math.max(largestCallEur, costEur);
        return { result, costEur };
    };

    for (const fixture of fixtures) {
        if (already.has(fixture.id)) {
            skipped += 1;
            continue;
        }
        try {
            const [baseRequest, candRequest] = [await input.baseline.build(fixture), await input.candidate.build(fixture)];
            const base = await call(() => input.generate(baseRequest, fixture.model));
            const cand = await call(() => input.generate(candRequest, fixture.model));

            const citations = citationCheck(base.result.text, candRequest, baseRequest);
            const identifiers = identifierCheck(base.result.text, cand.result.text);

            const sides = assignSides(fixture.id);
            const answers = { baseline: base.result.text, candidate: cand.result.text };
            const prompt = buildJudgePrompt({ question: userText(fixture.userMessage), a: answers[sides.a], b: answers[sides.b] });
            const judged = await call(() => input.judge(prompt, input.judgeModel));
            const verdict = parseVerdict(judged.result.text, sides);
            if (verdict === null) throw new Error("The judge reply was not A, B or TIE.");

            // Answers stay with the fixtures, in their own file; the results line holds none.
            fs.writeFileSync(path.join(answersDir, `${safeName(fixture.id)}.json`), JSON.stringify(answers, null, 2));
            const line: ResultLine = {
                id: fixture.id,
                set: fixture.set,
                verdict,
                sides,
                citations,
                identifiers,
                checksOk: citations.ok && identifiers.ok,
                costEur: {
                    baseline: base.costEur,
                    candidate: cand.costEur,
                    judge: judged.costEur,
                    total: base.costEur + cand.costEur + judged.costEur,
                },
                usage: { baseline: base.result.usage, candidate: cand.result.usage, judge: judged.result.usage },
            };
            fs.appendFileSync(resultsFile, JSON.stringify(line) + "\n");
            done += 1;
            consecutiveErrors = 0;
            log(`[replay] ${fixture.id}: ${verdict}`);
        } catch (error) {
            if (error instanceof BudgetStop) {
                log("[replay] stopping: the budget cannot cover the next call.");
                return { done, skipped, errors, stopped: "budget" };
            }
            if (error instanceof MissingCostError) {
                log(`[replay] stopping: ${error.message}`);
                return { done, skipped, errors, stopped: "missing-cost" };
            }
            // Message only, shortened: it is written to the results file.
            const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
            const line: ErrorLine = { id: fixture.id, set: fixture.set, error: message };
            fs.appendFileSync(resultsFile, JSON.stringify(line) + "\n");
            errors += 1;
            consecutiveErrors += 1;
            log(`[replay] ${fixture.id}: error`);
            if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                log(`[replay] stopping: ${MAX_CONSECUTIVE_ERRORS} errors in a row.`);
                return { done, skipped, errors, stopped: "errors" };
            }
        }
    }
    return { done, skipped, errors, stopped: "complete" };
}
