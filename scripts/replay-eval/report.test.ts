import { formatSummary, passes, tally } from "./report";

test.each([
    [{ n: 150, baselineWins: 30, candidateWins: 26, ties: 94, checkFailures: 0 }, true], // 2.7 points
    [{ n: 150, baselineWins: 30, candidateWins: 25, ties: 95, checkFailures: 0 }, false], // 3.3 points
    [{ n: 149, baselineWins: 0, candidateWins: 0, ties: 149, checkFailures: 0 }, false], // too few
    [{ n: 200, baselineWins: 10, candidateWins: 40, ties: 150, checkFailures: 1 }, false], // a check failed
    [{ n: 200, baselineWins: 16, candidateWins: 10, ties: 174, checkFailures: 0 }, true], // exactly 3.0 points
])("passes(%j) is %s", (r, ok) => {
    expect(passes({ set: "s", ...r }).ok).toBe(ok);
});

test("tally counts verdicts and check failures", () => {
    const result = tally("retrieval", [
        { verdict: "baseline", checksOk: true },
        { verdict: "candidate", checksOk: false },
        { verdict: "tie", checksOk: true },
        { verdict: "tie", checksOk: true },
    ]);
    expect(result).toEqual({ set: "retrieval", n: 4, baselineWins: 1, candidateWins: 1, ties: 2, checkFailures: 1 });
});

test("the summary names the verdict and its reason", () => {
    const text = formatSummary({ set: "s", n: 10, baselineWins: 0, candidateWins: 0, ties: 10, checkFailures: 0 });
    expect(text).toContain("FAIL");
    expect(text).toContain("only 10 fixtures");
});
