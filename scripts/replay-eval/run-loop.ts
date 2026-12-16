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
import { assignSides, buildJudgeContext, buildJudgePrompt, parseVerdict, swapSides, type Verdict } from "./judge";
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
    /** Verdict of the first judging order (answers shown as `sides`). Lines from before both orders existed have no `verdictSwapped`. */
    verdict: Verdict;
    /** Verdict of the swapped order (A and B exchanged). */
    verdictSwapped: Verdict;
    sides: { a: "baseline" | "candidate"; b: "baseline" | "candidate" };
    /** Zero-tolerance: every chunk the baseline answer cites is in the candidate request. */
    citations: { ok: boolean; missing: string[] };
    /** Identifiers of the baseline answer missing from the candidate answer, and the reverse. */
    identifiers: { candidateLoss: { ok: boolean; missing: string[] }; baselineLoss: { ok: boolean; missing: string[] } };
    costEur: { baseline: number; candidate: number; judge: number; judgeSwapped: number; total: number };
    usage: { baseline?: Usage; candidate?: Usage; judge?: Usage; judgeSwapped?: Usage };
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

const toJudged = (l: ResultLine, swapped: Verdict | undefined): JudgedLine => ({
    id: l.id,
    verdict: l.verdict,
    ...((l.verdictSwapped ?? swapped) !== undefined ? { verdictSwapped: (l.verdictSwapped ?? swapped)! } : {}),
    citationsOk: l.citations.ok,
    candidateLostIdentifiers: !l.identifiers.candidateLoss.ok,
    baselineLostIdentifiers: !l.identifiers.baselineLoss.ok,
});

/** A swapped-order judgement made later for a line written before both orders existed. */
export type SwappedLine = { id: string; verdictSwapped: Verdict; costEur: number };

/** `<run>.jsonl` -> `<run>.swapped.jsonl`, the sidecar rejudge.ts appends to. */
export const swappedFileFor = (resultsFile: string): string => resultsFile.replace(/\.jsonl$/, "") + ".swapped.jsonl";

const VERDICTS: readonly string[] = ["baseline", "candidate", "tie"];

/** The sidecar's verdicts by fixture id (the last entry of an id wins); a missing file or a torn line is not an error. */
export function readSwappedFile(file: string): Map<string, Verdict> {
    const out = new Map<string, Verdict>();
    if (!fs.existsSync(file)) return out;
    for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
        if (!raw.trim()) continue;
        try {
            const parsed = JSON.parse(raw) as Partial<SwappedLine> | null;
            if (parsed && typeof parsed.id === "string" && typeof parsed.verdictSwapped === "string" && VERDICTS.includes(parsed.verdictSwapped)) {
                out.set(parsed.id, parsed.verdictSwapped);
            }
        } catch {
            // A torn last line: that fixture is simply rejudged.
        }
    }
    return out;
}

/**
 * The verdict inputs of a run: only fixtures of the current list count; errors are shown, not hidden.
 * A judged line counts with the verdict both judging orders share (its own `verdictSwapped`, or the
 * sidecar's); one without a swapped verdict is counted in `singleOrder` and not tallied.
 */
export function summarizeResults(set: string, resultsFile: string, fixtureIds: Iterable<string>): SetResult {
    const { judged, errorIds } = readResultsFile(resultsFile);
    const sidecar = readSwappedFile(swappedFileFor(resultsFile));
    return tally(set, judged.map((l) => toJudged(l, sidecar.get(l.id))), errorIds, fixtureIds);
}

export const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");
const userText = (message: UIMessage): string => answerText(message);

export type StopReason = "complete" | "budget" | "errors" | "missing-cost" | "gateway-budget";

/** Thrown by a caller when the budget cannot cover the next call. */
export class BudgetStop extends Error {}

/** The gateway's own budget (key, user or team) is used up: every further call would be refused. */
export class GatewayBudgetExhausted extends Error {
    constructor() {
        super("The gateway reports its own budget as exhausted (\"Budget has been exceeded\"): stopping.");
        this.name = "GatewayBudgetExhausted";
    }
}

/** Reservation before the first real call costs are known. */
export const RESERVATION_WINDOW = 10;
export const RESERVATION_FACTOR = 1.5;
/** Pause before the single retry of a timed-out call. */
export const TIMEOUT_RETRY_PAUSE_MS = 30_000;

/** The error and its causes (the AI SDK wraps the last failure of its retries in `lastError`/`cause`). */
function errorChain(error: unknown): unknown[] {
    const chain: unknown[] = [];
    let current: unknown = error;
    for (let i = 0; i < 5 && current && typeof current === "object"; i++) {
        chain.push(current);
        const e = current as { cause?: unknown; lastError?: unknown };
        current = e.cause ?? e.lastError;
    }
    return chain.length ? chain : [error];
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : typeof e === "string" ? e : (e as { message?: unknown } | null)?.message?.toString() ?? "");

const statusOf = (e: unknown): number | undefined => {
    const o = e as { statusCode?: unknown; status?: unknown } | null;
    const raw = o?.statusCode ?? o?.status;
    return typeof raw === "number" ? raw : undefined;
};

/** HTTP 429 from the AI SDK (statusCode) or the gateway's text ("RateLimitError", "RESOURCE_EXHAUSTED"). */
export function isRateLimitError(error: unknown): boolean {
    return errorChain(error).some((e) => statusOf(e) === 429 || /RateLimitError|RESOURCE_EXHAUSTED/.test(messageOf(e)));
}

/** The SDK's timeout/abort error (or a 408/504), or LiteLLM's "Timeout" text. */
export function isTimeoutError(error: unknown): boolean {
    return errorChain(error).some((e) => {
        const name = (e as { name?: unknown } | null)?.name;
        const status = statusOf(e);
        return name === "TimeoutError" || name === "AbortError" || status === 408 || status === 504 || /timeout|timed out/i.test(messageOf(e));
    });
}

export const isGatewayBudgetError = (error: unknown): boolean => errorChain(error).some((e) => /Budget has been exceeded/i.test(messageOf(e)));

/** Answer generations and judge calls differ a lot in price, so each kind reserves from its own costs. */
export type CallKind = "answer" | "judge";

export type CallerOptions = {
    /** The pause before the timeout retry; injected so tests do not wait. */
    sleep?: (ms: number) => Promise<void>;
};

/**
 * The budgeted call wrapper shared by the replay loops. The estimate (per call kind: the larger of RESERVATION_FACTOR times the average and the largest of the last
 * RESERVATION_WINDOW real costs, or DEFAULT_ESTIMATE_EUR before the kind has a cost) is booked as spent BEFORE the call and reconciled to the real cost after it. If anything
 * throws in between (a crash, a 5xx, an unusable cost), the reservation stays booked: the gateway
 * may have billed, so the cap errs on the safe side. Exceptions: HTTP 429 releases it (a
 * rate-limited call is not billed); a timeout is retried once after a pause, keeping the first
 * reservation and reserving again; the gateway's own exhausted budget stops the run and releases the reservation too.
 */
export function createCaller(
    budget: Budget,
    usdEur: number,
    options: CallerOptions = {},
): (kind: CallKind, fn: () => Promise<Generated>) => Promise<{ result: Generated; costEur: number }> {
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const windows: Record<CallKind, number[]> = { answer: [], judge: [] };
    const reservation = (kind: CallKind): number => {
        const recent = windows[kind];
        if (!recent.length) return DEFAULT_ESTIMATE_EUR;
        return Math.max((recent.reduce((a, b) => a + b, 0) / recent.length) * RESERVATION_FACTOR, Math.max(...recent));
    };

    const attempt = async (kind: CallKind, fn: () => Promise<Generated>) => {
        const reserved = reservation(kind);
        if (!budget.canSpend(reserved)) throw new BudgetStop();
        budget.add(reserved);
        let result: Generated;
        try {
            result = await fn();
        } catch (error) {
            // Refused by the gateway (429 or its own budget): nothing was billed, so the reservation is released.
            if (isGatewayBudgetError(error)) {
                budget.reconcile(reserved, 0);
                throw new GatewayBudgetExhausted();
            }
            if (isRateLimitError(error)) budget.reconcile(reserved, 0);
            throw error;
        }
        const costEur = result.costUsd * usdEur;
        if (!Number.isFinite(costEur) || costEur <= 0) throw new MissingCostError();
        budget.reconcile(reserved, costEur);
        windows[kind].push(costEur);
        if (windows[kind].length > RESERVATION_WINDOW) windows[kind].shift();
        return { result, costEur };
    };

    return async (kind, fn) => {
        try {
            return await attempt(kind, fn);
        } catch (error) {
            if (!isTimeoutError(error) || isRateLimitError(error)) throw error;
            // A retry after a 504 can bill twice; it is bounded to one extra reservation.
            await sleep(TIMEOUT_RETRY_PAUSE_MS);
            return attempt(kind, fn);
        }
    };
}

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
    /**
     * --reuse-baseline-from: the stored baseline answer of a fixture. When given, no baseline call
     * is made; a fixture it returns undefined for is an error line, never a silent skip.
     */
    storedBaseline?: (fixture: Fixture) => string | undefined;
    /** Progress output: ids and counts only, never fixture content. */
    log?: (line: string) => void;
    /** The pause before a timeout retry (default: a real 30 s wait). */
    sleep?: CallerOptions["sleep"];
};

export type LoopOutcome = { done: number; skipped: number; errors: number; stopped: StopReason };

export async function runLoop(input: LoopInput): Promise<LoopOutcome> {
    const { fixtures, resultsFile, answersDir, budget, usdEur } = input;
    const log = input.log ?? (() => undefined);
    fs.mkdirSync(path.dirname(resultsFile), { recursive: true });
    fs.mkdirSync(answersDir, { recursive: true });
    const already = new Set(readResultLines(resultsFile).map((l) => l.id));

    const call = createCaller(budget, usdEur, { sleep: input.sleep });
    let done = 0;
    let skipped = 0;
    let errors = 0;
    let consecutiveErrors = 0;

    for (const fixture of fixtures) {
        if (already.has(fixture.id)) {
            skipped += 1;
            continue;
        }
        try {
            const usedModel = mapModel(input.modelMap, fixture.model);
            const [baseRequest, candRequest] = [await input.baseline.build(fixture), await input.candidate.build(fixture)];
            let base: { result: Generated; costEur: number };
            if (input.storedBaseline) {
                const stored = input.storedBaseline(fixture);
                if (stored === undefined) throw new Error("No stored baseline answer to reuse for this fixture.");
                base = { result: { text: stored, costUsd: 0 }, costEur: 0 };
            } else {
                base = await call("answer", () => input.generate(baseRequest, usedModel));
            }
            const cand = await call("answer", () => input.generate(candRequest, usedModel));

            const citations = citationCheck(base.result.text, candRequest, baseRequest);
            const identifiers = {
                candidateLoss: identifierCheck(base.result.text, cand.result.text),
                baselineLoss: identifierCheck(cand.result.text, base.result.text),
            };

            const sides = assignSides(fixture.id);
            const answers = { baseline: base.result.text, candidate: cand.result.text };
            const prompt = buildJudgePrompt({ context: buildJudgeContext(fixture.history), question: userText(fixture.userMessage), a: answers[sides.a], b: answers[sides.b] });
            const judged = await call("judge", () => input.judge(prompt, input.judgeModel));
            const verdict = parseVerdict(judged.result.text, sides);
            if (verdict === null) throw new Error("The judge reply was not A, B or TIE.");

            // The same pair again with A and B exchanged, so the judge's lean to one side cancels.
            const swappedSides = swapSides(sides);
            const swappedPrompt = buildJudgePrompt({ context: buildJudgeContext(fixture.history), question: userText(fixture.userMessage), a: answers[swappedSides.a], b: answers[swappedSides.b] });
            const judgedSwapped = await call("judge", () => input.judge(swappedPrompt, input.judgeModel));
            const verdictSwapped = parseVerdict(judgedSwapped.result.text, swappedSides);
            if (verdictSwapped === null) throw new Error("The judge reply was not A, B or TIE.");

            // Answers stay with the fixtures, in their own file; the results line holds none.
            fs.writeFileSync(path.join(answersDir, `${safeName(fixture.id)}.json`), JSON.stringify(answers, null, 2));
            const line: ResultLine = {
                id: fixture.id,
                set: fixture.set,
                fixtureModel: fixture.model,
                usedModel,
                verdict,
                verdictSwapped,
                sides,
                citations,
                identifiers,
                costEur: {
                    baseline: base.costEur,
                    candidate: cand.costEur,
                    judge: judged.costEur,
                    judgeSwapped: judgedSwapped.costEur,
                    total: base.costEur + cand.costEur + judged.costEur + judgedSwapped.costEur,
                },
                usage: { baseline: base.result.usage, candidate: cand.result.usage, judge: judged.result.usage, judgeSwapped: judgedSwapped.result.usage },
            };
            fs.appendFileSync(resultsFile, JSON.stringify(line) + "\n");
            done += 1;
            consecutiveErrors = 0;
            log(`[replay] ${fixture.id}: ${verdict}/${verdictSwapped}`);
        } catch (error) {
            if (error instanceof BudgetStop) {
                log("[replay] stopping: the budget cannot cover the next call.");
                return { done, skipped, errors, stopped: "budget" };
            }
            if (error instanceof GatewayBudgetExhausted) {
                log(`[replay] stopping: ${error.message}`);
                return { done, skipped, errors, stopped: "gateway-budget" };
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
