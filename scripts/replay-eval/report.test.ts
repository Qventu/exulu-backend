import { formatSummary, passes, tally, type JudgedLine, type SetResult } from "./report";

type Partial6 = Pick<SetResult, "n" | "baselineWins" | "candidateWins" | "ties" | "checkFailures"> &
    Partial<Pick<SetResult, "errors" | "notRun" | "candidateIdentifierLoss" | "baselineIdentifierLoss">>;
// The brief's table has no error, not-run or identifier fields: missing ones are 0 here, not in the types.
const full = (r: Partial6): SetResult => ({ set: "s", errors: 0, notRun: 0, candidateIdentifierLoss: 0, baselineIdentifierLoss: 0, ...r });

test.each([
    [{ n: 150, baselineWins: 30, candidateWins: 26, ties: 94, checkFailures: 0 }, true], // 2.7 points
    [{ n: 150, baselineWins: 30, candidateWins: 25, ties: 95, checkFailures: 0 }, false], // 3.3 points
    [{ n: 149, baselineWins: 0, candidateWins: 0, ties: 149, checkFailures: 0 }, false], // too few
    [{ n: 200, baselineWins: 10, candidateWins: 40, ties: 150, checkFailures: 1 }, false], // a check failed
    [{ n: 200, baselineWins: 16, candidateWins: 10, ties: 174, checkFailures: 0 }, true], // exactly 3.0 points
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, errors: 1 }, false], // unresolved error
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, notRun: 1 }, false], // a fixture never ran
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, candidateIdentifierLoss: 20, baselineIdentifierLoss: 15 }, false], // 3.3 points
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, candidateIdentifierLoss: 19, baselineIdentifierLoss: 15 }, true], // 2.7 points
    [{ n: 150, baselineWins: 0, candidateWins: 0, ties: 150, checkFailures: 0, candidateIdentifierLoss: 60, baselineIdentifierLoss: 60 }, true], // both lose alike
])("passes(%j) is %s", (r, ok) => {
    expect(passes(full(r)).ok).toBe(ok);
});

test("the reason names every rule that failed", () => {
    const reason = passes(full({ n: 10, baselineWins: 5, candidateWins: 0, ties: 5, checkFailures: 2, errors: 3, notRun: 4, candidateIdentifierLoss: 4 })).reason;
    for (const part of ["only 10 fixtures", "baseline ahead", "citation check", "unresolved after an error", "4 fixture(s) not run", "identifiers"]) expect(reason).toContain(part);
});

const line = (id: string, over: Partial<JudgedLine> = {}): JudgedLine => ({
    id,
    verdict: "tie",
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
        set: "retrieval", n: 4, baselineWins: 1, candidateWins: 1, ties: 2, checkFailures: 1, errors: 0, notRun: 0, candidateIdentifierLoss: 1, baselineIdentifierLoss: 1,
    });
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
