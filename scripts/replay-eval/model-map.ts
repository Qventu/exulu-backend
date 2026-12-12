// Mapping fixture models onto the models the gateway offers, and the availability check.
// Pure: run.ts does the one /v1/models fetch.

export type ModelMap = { exact: Map<string, string>; fallback?: string };

/** `from=to` entries; `*=to` is the catch-all. Malformed entries and duplicates are refused. */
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
export function mapModel(map: ModelMap | undefined, model: string): string {
    if (!map) return model;
    return map.exact.get(model) ?? map.fallback ?? model;
}

/** Fixture models after mapping, with the number of fixtures that use each. */
export function usedModelCounts(fixtureModels: readonly string[], map: ModelMap | undefined): Map<string, number> {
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

export function formatMissingModels(missing: { model: string; fixtures: number }[]): string {
    const lines = missing.map((m) => `  ${m.model}: ${m.fixtures} fixtures`);
    return `The gateway does not offer these answer models (after --model-map):\n${lines.join("\n")}\nAdd --model-map <from>=<to> or '*=<to>', or ask for the models to be enabled.`;
}

/** Answer-model table; `available` is undefined when nothing was checked. */
export function formatModelTable(fixtureModels: readonly string[], map: ModelMap | undefined, available?: ReadonlySet<string>): string {
    const byFixture = new Map<string, number>();
    for (const m of fixtureModels) byFixture.set(m, (byFixture.get(m) ?? 0) + 1);
    const rows = [...byFixture].map(([from, n]) => {
        const to = mapModel(map, from);
        const state = available === undefined ? "unchecked" : available.has(to) ? "available" : "MISSING";
        return `  ${from} -> ${to}: ${n} fixtures, ${state}`;
    });
    return rows.length ? rows.join("\n") : "  -";
}
