// Tally of a run and the pass/fail rule of the replay.
import { combineVerdicts, type Verdict } from "./judge";

export type SetResult = {
    set: string;
    n: number;
    baselineWins: number;
    candidateWins: number;
    /** Includes the pairs whose two judging orders disagree (`orderDisagreements`). */
    ties: number;
    /** Pairs whose verdict differs between the two judging orders; they are counted as ties. */
    orderDisagreements: number;
    /** Judged fixtures with only one judging order: not tallied, and a failure of the verdict. */
    singleOrder: number;
    /** Fixtures that failed the citation check (the one zero-tolerance check). */
    checkFailures: number;
    /** Fixtures whose last attempt errored and that have no judged result. */
    errors: number;
    /** Fixtures of the current list with neither a judged nor an error line (the run stopped before them). */
    notRun: number;
    /** Fixtures in which the candidate lost an identifier the baseline answer has. */
    candidateIdentifierLoss: number;
    /** Fixtures in which the baseline lost an identifier the candidate answer has. */
    baselineIdentifierLoss: number;
    /** Fixtures in which both sides lost an identifier (counted in both fields above). */
    bothIdentifierLoss: number;
};

export const MIN_FIXTURES = 150;
export const MAX_LEAD_POINTS = 3;
/** One-sided 95 % normal quantile. */
export const Z_ONE_SIDED_95 = 1.645;

/** One judged fixture, as far as the tally needs it. */
export type JudgedLine = {
    id: string;
    /** Verdict of the first judging order. */
    verdict: Verdict;
    /** Verdict of the swapped order; absent when the fixture was judged in one order only. */
    verdictSwapped?: Verdict;
    citationsOk: boolean;
    candidateLostIdentifiers: boolean;
    baselineLostIdentifiers: boolean;
};

/**
 * Only fixtures of the current list count, so lines of an earlier --limit or fixture set cannot
 * inflate n. An error id counts when it is in the list and has no judged line; a fixture of the
 * list with no line at all counts as not run.
 */
export function tally(set: string, judged: JudgedLine[], errorIds: Iterable<string>, currentIds: Iterable<string>): SetResult {
    const current = new Set(currentIds);
    const lines = new Map<string, JudgedLine>();
    for (const line of judged) if (current.has(line.id)) lines.set(line.id, line);
    const all = [...lines.values()];
    // Only fixtures judged in both orders are tallied; the verdict is the one both orders share.
    const list = all.filter((l) => l.verdictSwapped !== undefined);
    const final = (l: JudgedLine): Verdict => combineVerdicts(l.verdict, l.verdictSwapped!);
    const errored = new Set(errorIds);
    const unresolved = new Set([...errored].filter((id) => current.has(id) && !lines.has(id)));
    const notRun = [...current].filter((id) => !lines.has(id) && !errored.has(id)).length;
    return {
        set,
        n: list.length,
        baselineWins: list.filter((l) => final(l) === "baseline").length,
        candidateWins: list.filter((l) => final(l) === "candidate").length,
        ties: list.filter((l) => final(l) === "tie").length,
        orderDisagreements: list.filter((l) => l.verdict !== l.verdictSwapped).length,
        singleOrder: all.length - list.length,
        checkFailures: list.filter((l) => !l.citationsOk).length,
        errors: unresolved.size,
        notRun,
        candidateIdentifierLoss: list.filter((l) => l.candidateLostIdentifiers).length,
        baselineIdentifierLoss: list.filter((l) => l.baselineLostIdentifiers).length,
        bothIdentifierLoss: list.filter((l) => l.candidateLostIdentifiers && l.baselineLostIdentifiers).length,
    };
}

const points = (diff: number, n: number) => ((diff / n) * 100).toFixed(1);

/**
 * The baseline's lead in points, its standard error (the two win counts as a multinomial
 * with ties in the middle) and the one-sided 95 % lower bound of the lead.
 */
export function leadStats(result: Pick<SetResult, "n" | "baselineWins" | "candidateWins">): { leadPoints: number; sePoints: number; lowerBound: number } {
    const { n, baselineWins: b, candidateWins: c } = result;
    if (n <= 0) return { leadPoints: 0, sePoints: 0, lowerBound: 0 };
    const leadPoints = ((b - c) / n) * 100;
    const sePoints = (Math.sqrt(Math.max(0, b + c - ((b - c) * (b - c)) / n)) / n) * 100;
    return { leadPoints, sePoints, lowerBound: leadPoints - Z_ONE_SIDED_95 * sePoints };
}

/**
 * How many points more fixtures lose an identifier on the candidate side than on the baseline
 * side, with the standard error of that paired difference (only fixtures in which exactly one
 * side loses contribute) and its one-sided 95 % lower bound. Same form as leadStats.
 */
export function identifierLossStats(
    result: Pick<SetResult, "n" | "candidateIdentifierLoss" | "baselineIdentifierLoss" | "bothIdentifierLoss">,
): { diffPoints: number; sePoints: number; lowerBound: number } {
    const { n } = result;
    if (n <= 0) return { diffPoints: 0, sePoints: 0, lowerBound: 0 };
    const c = result.candidateIdentifierLoss - result.bothIdentifierLoss;
    const b = result.baselineIdentifierLoss - result.bothIdentifierLoss;
    const diffPoints = ((c - b) / n) * 100;
    const sePoints = (Math.sqrt(Math.max(0, b + c - ((c - b) * (c - b)) / n)) / n) * 100;
    return { diffPoints, sePoints, lowerBound: diffPoints - Z_ONE_SIDED_95 * sePoints };
}

/**
 * Pass when all of these hold:
 *  - at least 150 fixtures;
 *  - the data do not show, at one-sided 95 %, that the baseline is ahead by more than 3 points:
 *    lead - 1.645 * standard error must not exceed 3 (see leadStats). A set whose noise is
 *    large therefore tolerates a larger observed lead than a quiet one; the summary prints the
 *    smallest lead this set could flag;
 *  - no fixture judged in one order only (every pair is judged in both orders);
 *  - no citation failure, no unresolved error, no fixture of the list left unrun;
 *  - the data do not show, at one-sided 95 %, that the candidate loses identifiers in more
 *    than 3 points more fixtures than the baseline: difference - 1.645 * standard error must
 *    not exceed 3 (see identifierLossStats; Daniel, 2026-12-14).
 */
export function passes(result: SetResult): { ok: boolean; reason: string } {
    const failed: string[] = [];
    if (result.n < MIN_FIXTURES) failed.push(`only ${result.n} fixtures, ${MIN_FIXTURES} needed`);
    const stats = leadStats(result);
    if (stats.lowerBound > MAX_LEAD_POINTS) {
        failed.push(
            `baseline ahead by ${stats.leadPoints.toFixed(1)} points (standard error ${stats.sePoints.toFixed(1)}, one-sided 95% lower bound ${stats.lowerBound.toFixed(1)}), at most ${MAX_LEAD_POINTS} allowed`,
        );
    }
    if (result.singleOrder > 0) failed.push(`${result.singleOrder} fixture(s) judged in one order only`);
    if (result.checkFailures > 0) failed.push(`${result.checkFailures} fixture(s) failed the citation check`);
    if (result.errors > 0) failed.push(`${result.errors} fixture(s) unresolved after an error`);
    if (result.notRun > 0) failed.push(`${result.notRun} fixture(s) not run`);
    const loss = result.candidateIdentifierLoss - result.baselineIdentifierLoss;
    const idStats = identifierLossStats(result);
    if (idStats.lowerBound > MAX_LEAD_POINTS) {
        failed.push(
            `candidate loses identifiers in ${idStats.diffPoints.toFixed(1)} points more fixtures than the baseline (standard error ${idStats.sePoints.toFixed(1)}, one-sided 95% lower bound ${idStats.lowerBound.toFixed(1)}), at most ${MAX_LEAD_POINTS} allowed`,
        );
    }
    if (failed.length > 0) return { ok: false, reason: failed.join("; ") };
    return {
        ok: true,
        reason: `baseline lead ${stats.leadPoints.toFixed(1)} points (standard error ${stats.sePoints.toFixed(1)}, lower bound ${stats.lowerBound.toFixed(1)}), identifier loss difference ${points(loss, result.n)} points (standard error ${idStats.sePoints.toFixed(1)}), no citation failures, errors or unrun fixtures`,
    };
}

/** Counts only, never fixture content. */
export function formatSummary(result: SetResult): string {
    const verdict = passes(result);
    const { sePoints } = leadStats(result);
    return [
        `[replay] set ${result.set}: n=${result.n}, unresolved errors ${result.errors}, not run ${result.notRun}, single order ${result.singleOrder}`,
        `baseline wins ${result.baselineWins}, candidate wins ${result.candidateWins}, ties ${result.ties}, citation check failures ${result.checkFailures}`,
        `order disagreements ${result.orderDisagreements} (counted as ties); smallest baseline lead this set would flag: ${(MAX_LEAD_POINTS + Z_ONE_SIDED_95 * sePoints).toFixed(1)} points`,
        `identifier loss: candidate ${result.candidateIdentifierLoss}, baseline ${result.baselineIdentifierLoss}, both ${result.bothIdentifierLoss}`,
        `verdict: ${verdict.ok ? "PASS" : "FAIL"} (${verdict.reason})`,
    ].join("\n");
}
