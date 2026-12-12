// Replays recorded turns through two request layouts and judges the answers blind.
// Usage: npx tsx scripts/replay-eval/run.ts --instance newlift --set retrieval \
//          [--baseline today] [--candidate stage1] [--limit 150] --judge-model <model> \
//          [--model-map <from>=<to>]... [--model-map '*=<to>'] [--ids-file <path>]
//          [--assume-available <model>]... [--reuse-baseline-from <runId>] [--yes]
//
// --ids-file: only the fixtures whose ids are listed (one per line) run, in file order; --limit applies after it.
// --assume-available: that model passes the availability check although /v1/models does not list it.
// --reuse-baseline-from: baseline answers come from results/<runId>/answers (no baseline call). With
//   --baseline today --candidate today this is the A/A control run: same layout on both sides.
// Every pair is judged twice, with the answers in both orders.
//
// Environment: REPLAY_FIXTURE_DIR (fixtures, results and the shared budget file live there),
// REPLAY_LITELLM_BASE_URL and REPLAY_LITELLM_KEY (the gateway; the key is sent in the header
// named by REPLAY_LITELLM_AUTH_HEADER, default exulu-api-key, or as Bearer when that is "authorization"), REPLAY_BUDGET_EUR (default 100),
// REPLAY_USD_EUR (default 0.92). Without --yes the script only prints host, models, fixture
// count and budget, then exits without a single model call. Output is counts only, never
// fixture content; answers are written next to the fixtures.
//
// The loop, checks and judge are unit-tested; this file is the thin shell around them.
import fs from "node:fs";
import path from "node:path";
import { ARMS } from "./arms";
import { createBudget } from "./budget";
import { FIXTURE_SETS, parseIdsFile, selectFixtures, type Fixture, type FixtureSet } from "./fixture";
import { flagValue, flagValues } from "./args";
import { formatPreRunSummary } from "./gateway";
import { checkAvailability, formatMissingModels, formatModelTable, parseModelMap } from "./model-map";
import { resolveFixtureDir } from "./guard";
import { formatSummary } from "./report";
import { DEFAULT_USD_EUR, runLoop, safeName, summarizeResults } from "./run-loop";
import { createGatewayCalls, fetchAvailableModels, gatewayFromEnv, loadAllFixtures, numberFromEnv, repoRoots } from "./wiring";

const arg = (name: string): string | undefined => flagValue(process.argv, name);

/** The baseline answer a previous run stored for a fixture, or undefined when there is none. */
function storedBaselineReader(resultsDir: string, runId: string): (fixture: Fixture) => string | undefined {
    const answersDir = path.join(resultsDir, runId, "answers");
    if (!fs.existsSync(answersDir)) throw new Error(`--reuse-baseline-from: no answers folder for run ${runId}.`);
    return (fixture) => {
        const file = path.join(answersDir, `${safeName(fixture.id)}.json`);
        if (!fs.existsSync(file)) return undefined;
        try {
            const baseline = (JSON.parse(fs.readFileSync(file, "utf8")) as { baseline?: unknown }).baseline;
            return typeof baseline === "string" ? baseline : undefined;
        } catch {
            return undefined;
        }
    };
}

async function main() {
    const instance = arg("instance");
    const set = arg("set") as FixtureSet | undefined;
    const baselineId = (arg("baseline") ?? "today") as keyof typeof ARMS;
    const candidateId = (arg("candidate") ?? "stage1") as keyof typeof ARMS;
    const judgeModel = arg("judge-model") ?? process.env.REPLAY_JUDGE_MODEL;
    const limitRaw = arg("limit");
    if (!instance || !set || !FIXTURE_SETS.includes(set)) throw new Error(`Usage: --instance <name> --set ${FIXTURE_SETS.join("|")} --judge-model <model> [--yes]`);
    if (!ARMS[baselineId] || !ARMS[candidateId]) throw new Error(`Unknown arm: choose from ${Object.keys(ARMS).join(", ")}.`);
    if (!judgeModel) throw new Error("--judge-model (or REPLAY_JUDGE_MODEL) is required.");
    const limit = limitRaw ? Number(limitRaw) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) throw new Error("--limit must be a positive integer.");

    const modelMap = parseModelMap(flagValues(process.argv, "model-map"));
    const assumed = new Set(flagValues(process.argv, "assume-available"));
    const reuseFrom = arg("reuse-baseline-from");
    const idsFile = arg("ids-file");
    const gateway = gatewayFromEnv();

    const dir = resolveFixtureDir(process.env, repoRoots());
    const capEur = numberFromEnv("REPLAY_BUDGET_EUR", 100);
    const usdEur = numberFromEnv("REPLAY_USD_EUR", DEFAULT_USD_EUR);
    const budget = createBudget(path.join(dir, "budget.json"), capEur);
    const ids = idsFile ? parseIdsFile(fs.readFileSync(idsFile, "utf8")) : undefined;
    const fixtures = selectFixtures(loadAllFixtures(dir, instance, set), ids, limit);
    const storedBaseline = reuseFrom ? storedBaselineReader(path.join(dir, "results"), reuseFrom) : undefined;

    const runId = `${instance}-${set}-${baselineId}-${candidateId}`;
    const resultsFile = path.join(dir, "results", `${runId}.jsonl`);
    const answersDir = path.join(dir, "results", runId, "answers");

    const models = fixtures.map((f) => f.model);
    const { auth, baseUrl } = gateway;
    console.log(
        formatPreRunSummary({
            host: new URL(baseUrl).host,
            headerName: auth.headerName,
            judgeModel,
            fixtureCount: fixtures.length,
            spentEur: budget.spentEur(),
            capEur,
            extra:
                `[replay] answer models (availability is checked only with --yes):\n${formatModelTable(models, modelMap, undefined, assumed)}` +
                (assumed.size > 0 ? `\n[replay] assumed available without a listing: ${[...assumed].join(", ")}` : "") +
                (reuseFrom ? `\n[replay] baseline answers reused from run ${reuseFrom} (no baseline call)` : ""),
        }),
    );
    if (!process.argv.includes("--yes")) {
        console.log("[replay] nothing was called: pass --yes to run.");
        return;
    }

    // One read of the gateway's model list, before any answer is generated.
    const available = await fetchAvailableModels(gateway);
    console.log(`[replay] answer models, checked against the gateway:\n${formatModelTable(models, modelMap, available, assumed)}`);
    const { missing, judgeMissing } = checkAvailability(models, modelMap, judgeModel, available, assumed);
    if (missing.length > 0 || judgeMissing) throw new Error(formatMissingModels(missing, judgeMissing ? judgeModel : undefined));

    const { generate, judge } = createGatewayCalls(gateway);

    const outcome = await runLoop({
        fixtures,
        baseline: ARMS[baselineId],
        candidate: ARMS[candidateId],
        resultsFile,
        answersDir,
        budget,
        generate,
        judge,
        judgeModel,
        usdEur,
        modelMap,
        ...(storedBaseline ? { storedBaseline } : {}),
        log: console.log,
    });

    const result = summarizeResults(set, resultsFile, fixtures.map((f) => f.id));
    console.log(`[replay] run ${outcome.stopped}: ${outcome.done} new, ${outcome.skipped} skipped, ${outcome.errors} errors; spent EUR ${budget.spentEur().toFixed(2)} of ${capEur}.`);
    console.log(formatSummary(result));
}

main().catch((error) => {
    console.error(`[replay] run failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
});
