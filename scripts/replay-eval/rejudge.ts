// Adds the swapped-order judgement to result lines written before both orders existed.
// Usage: npx tsx scripts/replay-eval/rejudge.ts --instance newlift --run <runId> --judge-model <model> \
//          [--assume-available <model>]... [--yes]
//
// For every judged line of results/<runId>.jsonl without a `verdictSwapped` and without an entry in
// results/<runId>.swapped.jsonl, the stored answers (results/<runId>/answers) are shown to the judge
// with A and B exchanged, and {id, verdictSwapped, costEur} is appended to the sidecar. The results
// file is never rewritten. Same environment, budget file, reservation rule and --yes gate as run.ts:
// without --yes it prints host, judge model, the number of lines to judge and the budget, and exits
// without a model call. Sequential and resumable.
//
// The loop is unit-tested (rejudge-loop.ts); this file is the thin shell around it.
import fs from "node:fs";
import path from "node:path";
import { createBudget } from "./budget";
import { flagValue, flagValues } from "./args";
import { FIXTURE_SETS, type Fixture, type FixtureSet } from "./fixture";
import { formatPreRunSummary } from "./gateway";
import { resolveFixtureDir } from "./guard";
import { formatSummary } from "./report";
import { pendingRejudges, runRejudge } from "./rejudge-loop";
import { DEFAULT_USD_EUR, readResultLines, summarizeResults } from "./run-loop";
import { createGatewayCalls, fetchAvailableModels, gatewayFromEnv, loadAllFixtures, numberFromEnv, repoRoots } from "./wiring";

const arg = (name: string): string | undefined => flagValue(process.argv, name);

async function main() {
    const instance = arg("instance");
    const runId = arg("run");
    const judgeModel = arg("judge-model") ?? process.env.REPLAY_JUDGE_MODEL;
    if (!instance || !runId) throw new Error("Usage: --instance <name> --run <runId> --judge-model <model> [--yes]");
    if (!judgeModel) throw new Error("--judge-model (or REPLAY_JUDGE_MODEL) is required.");
    if (!/^[A-Za-z0-9._-]+$/.test(runId)) throw new Error("--run must be a plain run id (letters, digits, . _ -).");
    const assumed = new Set(flagValues(process.argv, "assume-available"));
    const gateway = gatewayFromEnv();

    const dir = resolveFixtureDir(process.env, repoRoots());
    const capEur = numberFromEnv("REPLAY_BUDGET_EUR", 100);
    const usdEur = numberFromEnv("REPLAY_USD_EUR", DEFAULT_USD_EUR);
    const budget = createBudget(path.join(dir, "budget.json"), capEur);
    const resultsFile = path.join(dir, "results", `${runId}.jsonl`);
    const answersDir = path.join(dir, "results", runId, "answers");
    if (!fs.existsSync(resultsFile)) throw new Error(`No results file for run ${runId}.`);

    const pending = pendingRejudges(resultsFile);
    const sets = [...new Set(pending.map((l) => l.set))];
    for (const s of sets) if (!FIXTURE_SETS.includes(s as FixtureSet)) throw new Error(`A result line names an unknown set "${s}".`);
    const fixtures: Fixture[] = sets.flatMap((s) => loadAllFixtures(dir, instance, s as FixtureSet));

    console.log(
        formatPreRunSummary({
            host: new URL(gateway.baseUrl).host,
            headerName: gateway.auth.headerName,
            judgeModel,
            fixtureCount: pending.length,
            spentEur: budget.spentEur(),
            capEur,
            extra: `[rejudge] ${pending.length} of ${readResultLines(resultsFile).length} judged lines have no swapped-order verdict (the fixture count above is the number to judge).`,
        }),
    );
    if (!process.argv.includes("--yes")) {
        console.log("[rejudge] nothing was called: pass --yes to run.");
        return;
    }
    if (pending.length === 0) {
        console.log("[rejudge] nothing to do.");
        return;
    }

    const available = await fetchAvailableModels(gateway);
    if (!available.has(judgeModel) && !assumed.has(judgeModel)) throw new Error(`The gateway does not offer the judge model "${judgeModel}".`);

    const { judge } = createGatewayCalls(gateway);
    const outcome = await runRejudge({ resultsFile, answersDir, fixtures, budget, judge, judgeModel, usdEur, log: console.log });
    console.log(`[rejudge] run ${outcome.stopped}: ${outcome.done} new, ${outcome.skipped} already done, ${outcome.errors} errors; spent EUR ${budget.spentEur().toFixed(2)} of ${capEur}.`);
    for (const s of sets) {
        const ids = readResultLines(resultsFile).filter((l) => l.set === s).map((l) => l.id);
        console.log(formatSummary(summarizeResults(s, resultsFile, ids)));
    }
}

main().catch((error) => {
    console.error(`[rejudge] failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
});
