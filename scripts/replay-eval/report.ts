// Tally of a run and the pass/fail rule of the replay.
import type { Verdict } from "./judge";

export type SetResult = {
    set: string;
    n: number;
    baselineWins: number;
    candidateWins: number;
    ties: number;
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
};

export const MIN_FIXTURES = 150;
export const MAX_LEAD_POINTS = 3;

/** One judged fixture, as far as the tally needs it. */
export type JudgedLine = {
    id: string;
    verdict: Verdict;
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
    const list = [...lines.values()];
    const errored = new Set(errorIds);
    const unresolved = new Set([...errored].filter((id) => current.has(id) && !lines.has(id)));
    const notRun = [...current].filter((id) => !lines.has(id) && !errored.has(id)).length;
    return {
        set,
        n: list.length,
        baselineWins: list.filter((l) => l.verdict === "baseline").length,
        candidateWins: list.filter((l) => l.verdict === "candidate").length,
        ties: list.filter((l) => l.verdict === "tie").length,
        checkFailures: list.filter((l) => !l.citationsOk).length,
        errors: unresolved.size,
        notRun,
        candidateIdentifierLoss: list.filter((l) => l.candidateLostIdentifiers).length,
        baselineIdentifierLoss: list.filter((l) => l.baselineLostIdentifiers).length,
    };
}

const points = (diff: number, n: number) => ((diff / n) * 100).toFixed(1);

/**
 * Pass: at least 150 fixtures, the baseline ahead by at most 3 points, no citation failure, no
 * unresolved error, no fixture of the list left unrun, and the candidate losing identifiers in at most 3 points more fixtures than
 * the baseline. Comparisons are integer (x * 100 <= 3 * n): no floating point at the boundary.
 */
export function passes(result: SetResult): { ok: boolean; reason: string } {
    const failed: string[] = [];
    if (result.n < MIN_FIXTURES) failed.push(`only ${result.n} fixtures, ${MIN_FIXTURES} needed`);
    const lead = result.baselineWins - result.candidateWins;
    if (lead * 100 > MAX_LEAD_POINTS * result.n) failed.push(`baseline ahead by ${points(lead, result.n)} points, at most ${MAX_LEAD_POINTS} allowed`);
    if (result.checkFailures > 0) failed.push(`${result.checkFailures} fixture(s) failed the citation check`);
    if (result.errors > 0) failed.push(`${result.errors} fixture(s) unresolved after an error`);
    if (result.notRun > 0) failed.push(`${result.notRun} fixture(s) not run`);
    const loss = result.candidateIdentifierLoss - result.baselineIdentifierLoss;
    if (loss * 100 > MAX_LEAD_POINTS * result.n) {
        failed.push(`candidate loses identifiers in ${points(loss, result.n)} points more fixtures than the baseline, at most ${MAX_LEAD_POINTS} allowed`);
    }
    if (failed.length > 0) return { ok: false, reason: failed.join("; ") };
    return { ok: true, reason: `baseline lead ${points(lead, result.n)} points, identifier loss difference ${points(loss, result.n)} points, no citation failures, errors or unrun fixtures` };
}

/** Counts only, never fixture content. */
export function formatSummary(result: SetResult): string {
    const verdict = passes(result);
    return [
        `[replay] set ${result.set}: n=${result.n}, unresolved errors ${result.errors}, not run ${result.notRun}`,
        `baseline wins ${result.baselineWins}, candidate wins ${result.candidateWins}, ties ${result.ties}, citation check failures ${result.checkFailures}`,
        `identifier loss: candidate ${result.candidateIdentifierLoss}, baseline ${result.baselineIdentifierLoss}`,
        `verdict: ${verdict.ok ? "PASS" : "FAIL"} (${verdict.reason})`,
    ].join("\n");
}
