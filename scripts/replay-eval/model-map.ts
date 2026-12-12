// Mapping fixture models onto the models the gateway offers, and the availability check.
// Pure: run.ts does the one /v1/models fetch.

export type ModelMap = { exact: Map<string, string>; fallback?: string };

/** How a fixture with an empty or missing model is listed, and the `from` that `--model-map '(none)=<model>'` maps. */
export const NO_MODEL = "(none)";

const modelKey = (model: string | null | undefined): string => (model && model.trim() ? model : NO_MODEL);

/** `from=to` entries; `*=to` is the catch-all (it applies when no exact entry matches). Malformed entries and duplicates are refused. */
export function parseModelMap(entries: readonly string[]): ModelMap {
    const map: ModelMap = { exact: new Map() };
    for (const entry of entries) {
        const i = entry.indexOf("=");
        const from = i === -1 ? "" : entry.slice(0, i).trim();
        const to = i === -1 ? "" : entry.slice(i + 1).trim();
        if (!from || !to) throw new Error(`--model-map expects <from>=<to> (or '*=<to>'), got "${entry}"`);
        if (from === "*") {
            if (map.fallback !== undefined) throw new Error("--model-map has more than one '*' entry");
            map.fallback = to;
        } else {
            if (map.exact.has(from)) throw new Error(`--model-map maps "${from}" twice`);
            map.exact.set(from, to);
        }
    }
    return map;
}

/** Exact entry first, then the catch-all, otherwise the name unchanged. */
export function mapModel(map: ModelMap | undefined, model: string | null | undefined): string {
    const key = modelKey(model);
    if (!map) return key;
    return map.exact.get(key) ?? map.fallback ?? key;
}

/** Fixture models after mapping, with the number of fixtures that use each. */
export function usedModelCounts(fixtureModels: readonly (string | null | undefined)[], map: ModelMap | undefined): Map<string, number> {
    const counts = new Map<string, number>();
    for (const m of fixtureModels) {
        const used = mapModel(map, m);
        counts.set(used, (counts.get(used) ?? 0) + 1);
    }
    return counts;
}

/** Models (after mapping) the gateway does not offer, with fixture counts. */
export function missingModels(counts: ReadonlyMap<string, number>, available: ReadonlySet<string>): { model: string; fixtures: number }[] {
    return [...counts].filter(([m]) => !available.has(m)).map(([model, fixtures]) => ({ model, fixtures }));
}

/** Model ids from an OpenAI-style `/v1/models` body. */
export function parseModelList(body: unknown): Set<string> {
    const data = (body as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) throw new Error("The gateway's /v1/models reply has no data list.");
    return new Set(data.map((m) => (m as { id?: unknown })?.id).filter((id): id is string => typeof id === "string"));
}

/** What the gateway lacks: answer models (after mapping) and whether the judge model is missing. */
export function checkAvailability(
    fixtureModels: readonly (string | null | undefined)[],
    map: ModelMap | undefined,
    judgeModel: string,
    listed: ReadonlySet<string>,
    assumed: ReadonlySet<string> = new Set(),
): { missing: { model: string; fixtures: number }[]; judgeMissing: boolean } {
    const available = new Set([...listed, ...assumed]);
    return { missing: missingModels(usedModelCounts(fixtureModels, map), available), judgeMissing: !available.has(judgeModel) };
}

export function formatMissingModels(missing: { model: string; fixtures: number }[], judgeModel?: string): string {
    const parts: string[] = [];
    if (missing.length > 0) {
        const lines = missing.map((m) => `  ${m.model}: ${m.fixtures} fixtures`);
        parts.push(`The gateway does not offer these answer models (after --model-map):\n${lines.join("\n")}\nAdd --model-map <from>=<to>, '*=<to>' or '${NO_MODEL}=<to>', or ask for the models to be enabled.`);
    }
    if (judgeModel !== undefined) parts.push(`The gateway does not offer the judge model "${judgeModel}".`);
    return parts.join("\n");
}

/**
 * Answer-model table; `available` is undefined when nothing was checked. A model in `assumed`
 * that the gateway does not list is shown as "assumed" (--assume-available).
 */
export function formatModelTable(
    fixtureModels: readonly (string | null | undefined)[],
    map: ModelMap | undefined,
    available?: ReadonlySet<string>,
    assumed: ReadonlySet<string> = new Set(),
): string {
    const byFixture = new Map<string, number>();
    for (const raw of fixtureModels) {
        const m = modelKey(raw);
        byFixture.set(m, (byFixture.get(m) ?? 0) + 1);
    }
    const rows = [...byFixture].map(([from, n]) => {
        const to = mapModel(map, from);
        const state = available === undefined ? "unchecked" : available.has(to) ? "available" : assumed.has(to) ? "assumed" : "MISSING";
        return `  ${from} -> ${to}: ${n} fixtures, ${state}`;
    });
    return rows.length ? rows.join("\n") : "  -";
}
