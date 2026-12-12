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
import { mapModel, type ModelMap } from "./model-map";
import { answerText } from "./fixture";
import { assignSides, buildJudgeContext, buildJudgePrompt, parseVerdict, type Verdict } from "./judge";
import { tally, type JudgedLine, type SetResult } from "./report";

export type Usage = { inputTokens?: number; outputTokens?: number };
export type Generated = { text: string; costUsd: number; usage?: Usage };
export type Generate = (request: ArmRequest, model: string) => Promise<Generated>;
export type Judge = (prompt: string, model: string) => Promise<Generated>;

/** Largest single-call cost estimate used before any call has been made. */
export const DEFAULT_ESTIMATE_EUR = 0.5;
export const MAX_CONSECUTIVE_ERRORS = 5;
export const DEFAULT_USD_EUR = 0.92;

/**
 * The gateway answered without a usable cost: no header, an unparseable one, or exactly 0
 * (LiteLLM reports 0 for models without pricing, which would keep the cap from ever binding).
 * Nothing can be accounted, so the run stops.
 */
export class MissingCostError extends Error {
    constructor() {
        super("The response has no usable x-litellm-response-cost (missing, unparseable or 0): refusing to guess the cost, stopping.");
        this.name = "MissingCostError";
    }
}

/** USD cost from the response headers of one call (`x-litellm-response-cost`). */
export function costFromHeaders(headers: Record<string, string> | Headers | undefined): number {
    const raw = headers instanceof Headers ? headers.get("x-litellm-response-cost") : headers?.["x-litellm-response-cost"];
    const cost = raw === undefined || raw === null || raw === "" ? NaN : Number(raw);
    if (!Number.isFinite(cost) || cost <= 0) throw new MissingCostError();
    return cost;
}

export type ResultLine = {
    id: string;
    set: string;
    /** The model the turn was recorded with, and the one that answered in this run (after --model-map). */
    fixtureModel: string;
    usedModel: string;
    verdict: Verdict;
    sides: { a: "baseline" | "candidate"; b: "baseline" | "candidate" };
    /** Zero-tolerance: every chunk the baseline answer cites is in the candidate request. */
    citations: { ok: boolean; missing: string[] };
    /** Identifiers of the baseline answer missing from the candidate answer, and the reverse. */
    identifiers: { candidateLoss: { ok: boolean; missing: string[] }; baselineLoss: { ok: boolean; missing: string[] } };
    costEur: { baseline: number; candidate: number; judge: number; total: number };
    usage: { baseline?: Usage; candidate?: Usage; judge?: Usage };
};
export type ErrorLine = { id: string; set: string; error: string };

const isJudged = (line: unknown): line is ResultLine => !!line && typeof line === "object" && "verdict" in line;

/** The judged lines and the ids of error lines of a results file. */
export function readResultsFile(file: string): { judged: ResultLine[]; errorIds: string[] } {
    const judged: ResultLine[] = [];
    const errorIds: string[] = [];
    if (!fs.existsSync(file)) return { judged, errorIds };
    for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
        if (!raw.trim()) continue;
        try {
            const parsed: unknown = JSON.parse(raw);
            if (isJudged(parsed)) judged.push(parsed);
            else if (parsed && typeof parsed === "object" && typeof (parsed as ErrorLine).id === "string") errorIds.push((parsed as ErrorLine).id);
        } catch {
            // A torn last line from an interrupted run: that fixture is simply redone.
        }
    }
    return { judged, errorIds };
}

/** The judged lines of a results file (error lines and unreadable lines are not results). */
export const readResultLines = (file: string): ResultLine[] => readResultsFile(file).judged;

const toJudged = (l: ResultLine): JudgedLine => ({
    id: l.id,
    verdict: l.verdict,
    citationsOk: l.citations.ok,
    candidateLostIdentifiers: !l.identifiers.candidateLoss.ok,
    baselineLostIdentifiers: !l.identifiers.baselineLoss.ok,
});

/** The verdict inputs of a run: only fixtures of the current list count; errors are shown, not hidden. */
export function summarizeResults(set: string, resultsFile: string, fixtureIds: Iterable<string>): SetResult {
    const { judged, errorIds } = readResultsFile(resultsFile);
    return tally(set, judged.map(toJudged), errorIds, fixtureIds);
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
    /** --model-map: answers are generated with the mapped model name. */
    modelMap?: ModelMap;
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

    /**
     * One call. The estimate is booked as spent BEFORE the call and reconciled to the real cost
     * after it. If anything throws in between (a crash, a timeout, a 5xx, an unusable cost), the
     * reservation stays booked: the gateway may have billed, so the cap errs on the safe side.
     */
    const call = async (fn: () => Promise<Generated>): Promise<{ result: Generated; costEur: number }> => {
        const reserved = largestCallEur || DEFAULT_ESTIMATE_EUR;
        if (!budget.canSpend(reserved)) throw new BudgetStop();
        budget.add(reserved);
        const result = await fn();
        const costEur = result.costUsd * usdEur;
        if (!Number.isFinite(costEur) || costEur <= 0) throw new MissingCostError();
        budget.reconcile(reserved, costEur);
        largestCallEur = Math.max(largestCallEur, costEur);
        return { result, costEur };
    };

    for (const fixture of fixtures) {
        if (already.has(fixture.id)) {
            skipped += 1;
            continue;
        }
        try {
            const usedModel = mapModel(input.modelMap, fixture.model);
            const [baseRequest, candRequest] = [await input.baseline.build(fixture), await input.candidate.build(fixture)];
            const base = await call(() => input.generate(baseRequest, usedModel));
            const cand = await call(() => input.generate(candRequest, usedModel));

            const citations = citationCheck(base.result.text, candRequest, baseRequest);
            const identifiers = {
                candidateLoss: identifierCheck(base.result.text, cand.result.text),
                baselineLoss: identifierCheck(cand.result.text, base.result.text),
            };

            const sides = assignSides(fixture.id);
            const answers = { baseline: base.result.text, candidate: cand.result.text };
            const prompt = buildJudgePrompt({ context: buildJudgeContext(fixture.history), question: userText(fixture.userMessage), a: answers[sides.a], b: answers[sides.b] });
            const judged = await call(() => input.judge(prompt, input.judgeModel));
            const verdict = parseVerdict(judged.result.text, sides);
            if (verdict === null) throw new Error("The judge reply was not A, B or TIE.");

            // Answers stay with the fixtures, in their own file; the results line holds none.
            fs.writeFileSync(path.join(answersDir, `${safeName(fixture.id)}.json`), JSON.stringify(answers, null, 2));
            const line: ResultLine = {
                id: fixture.id,
                set: fixture.set,
                fixtureModel: fixture.model,
                usedModel,
                verdict,
                sides,
                citations,
                identifiers,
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
