// Replays recorded turns through two request layouts and judges the answers blind.
// Usage: npx tsx scripts/replay-eval/run.ts --instance newlift --set retrieval \
//          [--baseline today] [--candidate stage1] [--limit 150] --judge-model <model> \
//          [--model-map <from>=<to>]... [--model-map '*=<to>'] [--yes]
//
// Environment: REPLAY_FIXTURE_DIR (fixtures, results and the shared budget file live there),
// REPLAY_LITELLM_BASE_URL and REPLAY_LITELLM_KEY (the gateway; the key is sent in the header
// named by REPLAY_LITELLM_AUTH_HEADER, default exulu-api-key, or as Bearer when that is "authorization"), REPLAY_BUDGET_EUR (default 100),
// REPLAY_USD_EUR (default 0.92). Without --yes the script only prints host, models, fixture
// count and budget, then exits without a single model call. Output is counts only, never
// fixture content; answers are written next to the fixtures.
//
// The loop, checks and judge are unit-tested; this file is the thin shell around them.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText } from "ai";
import { ARMS } from "./arms";
import { createBudget } from "./budget";
import { FIXTURE_SETS, type Fixture, type FixtureSet } from "./fixture";
import { flagValue, flagValues } from "./args";
import { formatPreRunSummary, gatewayAuth } from "./gateway";
import { checkAvailability, formatMissingModels, formatModelTable, parseModelList, parseModelMap } from "./model-map";
import { resolveFixtureDir } from "./guard";
import { formatSummary } from "./report";
import { DEFAULT_USD_EUR, costFromHeaders, runLoop, summarizeResults, type Generate, type Judge } from "./run-loop";

const arg = (name: string): string | undefined => flagValue(process.argv, name);

function repoRoots(): string[] {
    const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const roots = [here];
    try {
        const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: here, encoding: "utf8" }).trim();
        roots.push(path.dirname(commonDir));
    } catch {
        // Not a git checkout: the script's own tree is still refused.
    }
    return roots;
}

const numberFromEnv = (name: string, fallback: number): number => {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got "${raw}".`);
    return value;
};

function loadFixtures(dir: string, instance: string, set: FixtureSet, limit: number | undefined): Fixture[] {
    const folder = path.join(dir, instance, set);
    if (!fs.existsSync(folder)) throw new Error(`No fixtures at ${folder}: run extract-fixtures first.`);
    const files = fs.readdirSync(folder).filter((f) => f.endsWith(".json")).sort();
    const fixtures = files.map((f) => JSON.parse(fs.readFileSync(path.join(folder, f), "utf8")) as Fixture);
    return limit ? fixtures.slice(0, limit) : fixtures;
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
    const baseUrl = process.env.REPLAY_LITELLM_BASE_URL?.trim().replace(/\/+$/, "");
    const apiKey = process.env.REPLAY_LITELLM_KEY?.trim();
    if (!baseUrl || !apiKey) throw new Error("REPLAY_LITELLM_BASE_URL and REPLAY_LITELLM_KEY must be set.");

    const dir = resolveFixtureDir(process.env, repoRoots());
    const capEur = numberFromEnv("REPLAY_BUDGET_EUR", 100);
    const usdEur = numberFromEnv("REPLAY_USD_EUR", DEFAULT_USD_EUR);
    const budget = createBudget(path.join(dir, "budget.json"), capEur);
    const fixtures = loadFixtures(dir, instance, set, limit);

    const runId = `${instance}-${set}-${baselineId}-${candidateId}`;
    const resultsFile = path.join(dir, "results", `${runId}.jsonl`);
    const answersDir = path.join(dir, "results", runId, "answers");

    const models = fixtures.map((f) => f.model);
    const auth = gatewayAuth(apiKey, process.env.REPLAY_LITELLM_AUTH_HEADER);
    console.log(
        formatPreRunSummary({
            host: new URL(baseUrl).host,
            headerName: auth.headerName,
            judgeModel,
            fixtureCount: fixtures.length,
            spentEur: budget.spentEur(),
            capEur,
            extra: `[replay] answer models (availability is checked only with --yes):\n${formatModelTable(models, modelMap)}`,
        }),
    );
    if (!process.argv.includes("--yes")) {
        console.log("[replay] nothing was called: pass --yes to run.");
        return;
    }

    // One read of the gateway's model list, before any answer is generated.
    const listResponse = await fetch(`${baseUrl}/v1/models`, { headers: auth.requestHeaders });
    if (!listResponse.ok) throw new Error(`The gateway's /v1/models answered HTTP ${listResponse.status}.`);
    const available = parseModelList(await listResponse.json());
    console.log(`[replay] answer models, checked against the gateway:\n${formatModelTable(models, modelMap, available)}`);
    const { missing, judgeMissing } = checkAvailability(models, modelMap, judgeModel, available);
    if (missing.length > 0 || judgeMissing) throw new Error(formatMissingModels(missing, judgeMissing ? judgeModel : undefined));

    const provider = createOpenAICompatible({ name: "replay-litellm", baseURL: `${baseUrl}/v1`, apiKey: auth.apiKey, headers: auth.headers });
    const generate: Generate = async (request, model) => {
        const result = await generateText({ model: provider(model), system: request.system, messages: request.messages, temperature: 0, maxRetries: 0 });
        return {
            text: result.text,
            costUsd: costFromHeaders(result.response.headers as Record<string, string> | undefined),
            usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens },
        };
    };
    const judge: Judge = async (prompt, model) => {
        const result = await generateText({ model: provider(model), prompt, temperature: 0, maxRetries: 0 });
        return {
            text: result.text,
            costUsd: costFromHeaders(result.response.headers as Record<string, string> | undefined),
            usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens },
        };
    };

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
