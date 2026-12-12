// Tally of a run and the pass/fail rule of the replay.
import type { Verdict } from "./judge";

export type SetResult = { set: string; n: number; baselineWins: number; candidateWins: number; ties: number; checkFailures: number };

export const MIN_FIXTURES = 150;
export const MAX_BASELINE_LEAD_POINTS = 3;

/** One judged fixture, as far as the tally needs it. */
export type JudgedLine = { verdict: Verdict; checksOk: boolean };

export function tally(set: string, lines: JudgedLine[]): SetResult {
    return {
        set,
        n: lines.length,
        baselineWins: lines.filter((l) => l.verdict === "baseline").length,
        candidateWins: lines.filter((l) => l.verdict === "candidate").length,
        ties: lines.filter((l) => l.verdict === "tie").length,
        checkFailures: lines.filter((l) => !l.checksOk).length,
    };
}

/** Pass: at least 150 fixtures, the baseline ahead by at most 3 points, no check failure. */
export function passes(result: SetResult): { ok: boolean; reason: string } {
    if (result.n < MIN_FIXTURES) return { ok: false, reason: `only ${result.n} fixtures, ${MIN_FIXTURES} needed` };
    if (result.checkFailures > 0) return { ok: false, reason: `${result.checkFailures} fixture(s) failed a deterministic check` };
    const lead = result.baselineWins - result.candidateWins;
    // Integer comparison: lead / n * 100 <= 3 without floating point at the boundary.
    if (lead * 100 > MAX_BASELINE_LEAD_POINTS * result.n) {
        return { ok: false, reason: `baseline ahead by ${((lead / result.n) * 100).toFixed(1)} points, at most ${MAX_BASELINE_LEAD_POINTS} allowed` };
    }
    return { ok: true, reason: `baseline lead ${((lead / result.n) * 100).toFixed(1)} points, no check failures` };
}

/** Counts only, never fixture content. */
export function formatSummary(result: SetResult): string {
    const verdict = passes(result);
    return [
        `[replay] set ${result.set}: n=${result.n}`,
        `baseline wins ${result.baselineWins}, candidate wins ${result.candidateWins}, ties ${result.ties}, check failures ${result.checkFailures}`,
        `verdict: ${verdict.ok ? "PASS" : "FAIL"} (${verdict.reason})`,
    ].join("\n");
}
