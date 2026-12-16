// The shell pieces run.ts and rejudge.ts share: repository roots, env numbers, the gateway
// connection, the model-list check and the fixture folder reader. Real I/O lives here (and in
// the two scripts); everything that decides something is in the tested modules.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText } from "ai";
import type { Fixture, FixtureSet } from "./fixture";
import { gatewayAuth, type GatewayAuth } from "./gateway";
import { parseModelList } from "./model-map";
import { costFromHeaders, type Generate, type Judge } from "./run-loop";

/** This checkout and, for a worktree, the main checkout: fixtures and results may land in neither. */
export function repoRoots(): string[] {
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

export const numberFromEnv = (name: string, fallback: number): number => {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got "${raw}".`);
    return value;
};

/** Every fixture of `<dir>/<instance>/<set>`, in file-name order. */
export function loadAllFixtures(dir: string, instance: string, set: FixtureSet): Fixture[] {
    const folder = path.join(dir, instance, set);
    if (!fs.existsSync(folder)) throw new Error(`No fixtures at ${folder}: run extract-fixtures first.`);
    const files = fs.readdirSync(folder).filter((f) => f.endsWith(".json")).sort();
    return files.map((f) => JSON.parse(fs.readFileSync(path.join(folder, f), "utf8")) as Fixture);
}

export type Gateway = { baseUrl: string; auth: GatewayAuth };

/** REPLAY_LITELLM_BASE_URL / REPLAY_LITELLM_KEY / REPLAY_LITELLM_AUTH_HEADER. */
export function gatewayFromEnv(): Gateway {
    const baseUrl = process.env.REPLAY_LITELLM_BASE_URL?.trim().replace(/\/+$/, "");
    const apiKey = process.env.REPLAY_LITELLM_KEY?.trim();
    if (!baseUrl || !apiKey) throw new Error("REPLAY_LITELLM_BASE_URL and REPLAY_LITELLM_KEY must be set.");
    return { baseUrl, auth: gatewayAuth(apiKey, process.env.REPLAY_LITELLM_AUTH_HEADER) };
}

/** One read of the gateway's model list. */
export async function fetchAvailableModels(gateway: Gateway): Promise<Set<string>> {
    const response = await fetch(`${gateway.baseUrl}/v1/models`, { headers: gateway.auth.requestHeaders });
    if (!response.ok) throw new Error(`The gateway's /v1/models answered HTTP ${response.status}.`);
    return parseModelList(await response.json());
}

/** The two real model calls, as the loops take them. */
export function createGatewayCalls(gateway: Gateway): { generate: Generate; judge: Judge } {
    const provider = createOpenAICompatible({ name: "replay-litellm", baseURL: `${gateway.baseUrl}/v1`, apiKey: gateway.auth.apiKey, headers: gateway.auth.headers });
    const usageOf = (u: { inputTokens?: number; outputTokens?: number }) => ({ inputTokens: u.inputTokens, outputTokens: u.outputTokens });
    const generate: Generate = async (request, model) => {
        const result = await generateText({ model: provider(model), system: request.system, messages: request.messages, temperature: 0, maxRetries: 0 });
        return { text: result.text, costUsd: costFromHeaders(result.response.headers as Record<string, string> | undefined), usage: usageOf(result.usage) };
    };
    const judge: Judge = async (prompt, model) => {
        const result = await generateText({ model: provider(model), prompt, temperature: 0, maxRetries: 0 });
        return { text: result.text, costUsd: costFromHeaders(result.response.headers as Record<string, string> | undefined), usage: usageOf(result.usage) };
    };
    return { generate, judge };
}
