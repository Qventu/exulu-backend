import { formatSummary, identifierLossStats, leadStats, passes, tally, type JudgedLine, type SetResult } from "./report";

type Partial6 = Pick<SetResult, "n" | "baselineWins" | "candidateWins" | "ties" | "checkFailures"> &
    Partial<Pick<SetResult, "errors" | "notRun" | "candidateIdentifierLoss" | "baselineIdentifierLoss" | "bothIdentifierLoss" | "singleOrder" | "orderDisagreements">>;
// The brief's table has no error, not-run or identifier fields: missing ones are 0 here, not in the types.
const full = (r: Partial6): SetResult => ({ set: "s", singleOrder: 0, orderDisagreements: 0, errors: 0, notRun: 0, candidateIdentifierLoss: 0, baselineIdentifierLoss: 0, bothIdentifierLoss: 0, ...r });

test.each([
    [{ n: 150, baselineWins: 30, candidateWins: 26, ties: 94, checkFailures: 0 }, true], // 2.7 points
    [{ n: 150, baselineWins: 30, candidateWins: 25, ties: 95, checkFailures: 0 }, true], // 3.3 points, but within the noise (lower bound below 3)
    [{ n: 160, baselineWins: 80, candidateWins: 40, ties: 40, checkFailures: 0 }, false], // a clear loss: 25 points, lower bound 14
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, singleOrder: 1 }, false], // one order only
    [{ n: 149, baselineWins: 0, candidateWins: 0, ties: 149, checkFailures: 0 }, false], // too few
    [{ n: 200, baselineWins: 10, candidateWins: 40, ties: 150, checkFailures: 1 }, false], // a check failed
    [{ n: 200, baselineWins: 16, candidateWins: 10, ties: 174, checkFailures: 0 }, true], // exactly 3.0 points
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, errors: 1 }, false], // unresolved error
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, notRun: 1 }, false], // a fixture never ran
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, candidateIdentifierLoss: 20, baselineIdentifierLoss: 15 }, true], // 3.3 points, but within the noise
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, candidateIdentifierLoss: 40, baselineIdentifierLoss: 10 }, false], // a clear loss: 20 points, lower bound 12.7
    [{ n: 160, baselineWins: 28, candidateWins: 33, ties: 99, checkFailures: 0, candidateIdentifierLoss: 64, baselineIdentifierLoss: 59, bothIdentifierLoss: 35 }, true], // the ALGI dedupe run
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, candidateIdentifierLoss: 19, baselineIdentifierLoss: 15 }, true], // 2.7 points
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, candidateIdentifierLoss: 60, baselineIdentifierLoss: 60 }, true], // both lose alike
])("passes(%j) is %s", (r, ok) => {
    expect(passes(full(r)).ok).toBe(ok);
});

test("the reason names every rule that failed", () => {
    const reason = passes(full({ n: 10, baselineWins: 5, candidateWins: 0, ties: 5, checkFailures: 2, errors: 3, notRun: 4, candidateIdentifierLoss: 4, singleOrder: 2 })).reason;
    for (const part of ["only 10 fixtures", "baseline ahead", "standard error", "lower bound", "citation check", "unresolved after an error", "4 fixture(s) not run", "2 fixture(s) judged in one order only", "identifiers"]) expect(reason).toContain(part);
});

const line = (id: string, over: Partial<JudgedLine> = {}): JudgedLine => ({
    id,
    verdict: "tie",
    verdictSwapped: over.verdictSwapped ?? over.verdict ?? "tie",
    citationsOk: true,
    candidateLostIdentifiers: false,
    baselineLostIdentifiers: false,
    ...over,
});

test("tally counts verdicts, citation failures and identifier losses", () => {
    const result = tally(
        "retrieval",
        [line("a", { verdict: "baseline" }), line("b", { verdict: "candidate", citationsOk: false, candidateLostIdentifiers: true }), line("c"), line("d", { baselineLostIdentifiers: true })],
        [],
        ["a", "b", "c", "d"],
    );
    expect(result).toEqual({
        set: "retrieval", n: 4, baselineWins: 1, candidateWins: 1, ties: 2, orderDisagreements: 0, singleOrder: 0, checkFailures: 1, errors: 0, notRun: 0, candidateIdentifierLoss: 1, baselineIdentifierLoss: 1, bothIdentifierLoss: 0,
    });
});

test("identifierLossStats: paired difference, fixtures in which both sides lose cancel out", () => {
    const stats = identifierLossStats({ n: 160, candidateIdentifierLoss: 64, baselineIdentifierLoss: 59, bothIdentifierLoss: 35 });
    expect(stats.diffPoints).toBeCloseTo(3.125, 3);
    expect(stats.sePoints).toBeCloseTo(4.54, 1);
    expect(stats.lowerBound).toBeLessThan(3);
    expect(identifierLossStats({ n: 0, candidateIdentifierLoss: 0, baselineIdentifierLoss: 0, bothIdentifierLoss: 0 })).toEqual({ diffPoints: 0, sePoints: 0, lowerBound: 0 });
});

test("tally ignores ids outside the current list; an error counts until the fixture has a judged line", () => {
    const result = tally("s", [line("a"), line("stale")], ["a", "b", "b", "stale-err"], ["a", "b", "c"]);
    expect(result.n).toBe(1);
    expect(result.errors).toBe(1); // b only: a was resolved, stale-err is not in the list
    expect(result.notRun).toBe(1); // c: neither judged nor errored
});

test("a fixture of the current list without any line counts as not run, once", () => {
    // A budget stop or a missing cost header ends the run before d and e are reached.
    const result = tally("s", [line("a"), line("b")], ["c"], ["a", "b", "c", "d", "e", "e"]);
    expect(result).toMatchObject({ n: 2, errors: 1, notRun: 2 });
    expect(passes(result).reason).toContain("2 fixture(s) not run");
    // A complete run has none.
    expect(tally("s", [line("a")], ["b"], ["a", "b"]).notRun).toBe(0);
});

test("the summary shows the fixtures that never ran", () => {
    const text = formatSummary(full({ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, notRun: 7 }));
    expect(text).toContain("not run 7");
    expect(text).toContain("FAIL");
    expect(text).toContain("7 fixture(s) not run");
});

test("the summary shows unresolved errors and the verdict reason", () => {
    const text = formatSummary(full({ n: 10, baselineWins: 0, candidateWins: 0, ties: 10, checkFailures: 0, errors: 2 }));
    expect(text).toContain("unresolved errors 2");
    expect(text).toContain("FAIL");
    expect(text).toContain("only 10 fixtures");
});

describe("both judging orders", () => {
    test("a pair counts with the verdict both orders share; a disagreement is a tie and is counted", () => {
        const result = tally(
            "s",
            [
                line("a", { verdict: "baseline", verdictSwapped: "baseline" }),
                line("b", { verdict: "baseline", verdictSwapped: "candidate" }), // the judge only likes side B
                line("c", { verdict: "baseline", verdictSwapped: "tie" }),
                line("d", { verdict: "candidate", verdictSwapped: "candidate" }),
            ],
            [],
            ["a", "b", "c", "d"],
        );
        expect(result).toMatchObject({ n: 4, baselineWins: 1, candidateWins: 1, ties: 2, orderDisagreements: 2, singleOrder: 0 });
    });

    test("a line with one order only is counted in singleOrder, not tallied, and fails the verdict", () => {
        const single: JudgedLine = { ...line("b", { verdict: "baseline" }), verdictSwapped: undefined };
        const result = tally("s", [line("a"), single], [], ["a", "b"]);
        expect(result).toMatchObject({ n: 1, baselineWins: 0, ties: 1, singleOrder: 1 });
        expect(passes({ ...result, n: 150 }).reason).toContain("1 fixture(s) judged in one order only");
    });
});

describe("leadStats", () => {
    test("57 / 48 / 55 (n=160): lead 5.6 points, standard error about 6.4, bound below 3", () => {
        const stats = leadStats({ n: 160, baselineWins: 57, candidateWins: 48 });
        expect(stats.leadPoints).toBeCloseTo(5.625, 3);
        expect(stats.sePoints).toBeCloseTo(6.4, 1);
        expect(stats.lowerBound).toBeCloseTo(5.625 - 1.645 * stats.sePoints, 10);
        expect(stats.lowerBound).toBeLessThan(3);
        expect(passes(full({ n: 160, baselineWins: 57, candidateWins: 48, ties: 55, checkFailures: 0 })).ok).toBe(true);
    });

    test("80 / 40 / 40 (n=160) is a clear loss", () => {
        const stats = leadStats({ n: 160, baselineWins: 80, candidateWins: 40 });
        expect(stats.leadPoints).toBeCloseTo(25, 5);
        expect(stats.lowerBound).toBeGreaterThan(3);
        const verdict = passes(full({ n: 160, baselineWins: 80, candidateWins: 40, ties: 40, checkFailures: 0 }));
        expect(verdict.ok).toBe(false);
        expect(verdict.reason).toContain("baseline ahead by 25.0 points (standard error 6.6, one-sided 95% lower bound 14.2)");
    });

    test("an empty set has no lead and no division by zero", () => {
        expect(leadStats({ n: 0, baselineWins: 0, candidateWins: 0 })).toEqual({ leadPoints: 0, sePoints: 0, lowerBound: 0 });
    });

    test("the summary shows the order disagreements and the smallest lead the set would flag", () => {
        const text = formatSummary(full({ n: 160, baselineWins: 57, candidateWins: 48, ties: 55, checkFailures: 0, orderDisagreements: 30 }));
        const se = leadStats({ n: 160, baselineWins: 57, candidateWins: 48 }).sePoints;
        expect(text).toContain("order disagreements 30");
        expect(text).toContain(`smallest baseline lead this set would flag: ${(3 + 1.645 * se).toFixed(1)} points`);
    });
});
