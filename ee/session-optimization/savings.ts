import { UTILITY_CALLS_STATISTIC } from "./utility-model";
import { postgresClient } from "@SRC/postgres/client";
import { ENERGY_HIGH_STATISTIC, ENERGY_LOW_STATISTIC, ENERGY_TABLE_VERSION } from "./energy";
import { sessionOptimizationLicensed } from "./licence";
import { ALWAYS_ON_MEASURES, SWITCHABLE_MEASURES } from "./measures";

export type SessionOptimizationSaving = { measure: string; tokens: number; alwaysOn: boolean };
export type SessionOptimizationSavings = {
    days: number;
    inputTokens: number;
    savedTokens: number;
    savedShare: number;
    /** Auxiliary calls moved onto the utility model. Calls, never part of savedTokens or savedShare. */
    utilityCalls: number;
    /** Estimated electricity the saved tokens did not need, in Wh. A range; 0 when unlicensed or nothing was written. */
    energyLowWh: number;
    energyHighWh: number;
    energyTableVersion: number;
    measures: SessionOptimizationSaving[];
};

const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;
const MS_PER_DAY = 86_400_000;

export const SAVED_TOKENS_STATISTIC = "optimization_saved_tokens";
/** Written next to the saved counters by recordLedgerStatistics, labelled with the agent id. */
export const INPUT_TOKENS_STATISTIC = "optimization_input_tokens";

function clampDays(days: number | undefined | null): number {
    if (typeof days !== "number" || !Number.isFinite(days)) return DEFAULT_DAYS;
    return Math.min(MAX_DAYS, Math.max(1, Math.floor(days)));
}

/** The first day of the period, as YYYY-MM-DD in UTC: the same day arithmetic updateStatistic writes with. */
function periodStart(days: number): string {
    return new Date(Date.now() - (days - 1) * MS_PER_DAY).toISOString().split("T")[0] as string;
}

type Energy = { lowWh: number; highWh: number };
const NO_ENERGY: Energy = { lowWh: 0, highWh: 0 };

function assemble(
    days: number,
    inputTokens: number,
    utilityCalls: number,
    byMeasure: Map<string, number>,
    energy: Energy = NO_ENERGY,
): SessionOptimizationSavings {
    const known: string[] = [...SWITCHABLE_MEASURES, ...ALWAYS_ON_MEASURES];
    const extra = [...byMeasure.keys()].filter((m) => !known.includes(m)).sort();
    const alwaysOn = (m: string) => (ALWAYS_ON_MEASURES as readonly string[]).includes(m);
    const measures = [...known, ...extra].map((measure) => ({
        measure,
        tokens: Math.max(0, byMeasure.get(measure) ?? 0),
        alwaysOn: alwaysOn(measure),
    }));
    const savedTokens = measures.reduce((sum, m) => sum + m.tokens, 0);
    const denominator = savedTokens + inputTokens;
    return {
        days,
        inputTokens,
        savedTokens,
        savedShare: denominator > 0 ? Math.min(1, Math.max(0, savedTokens / denominator)) : 0,
        utilityCalls,
        energyLowWh: energy.lowWh,
        energyHighWh: energy.highWh,
        energyTableVersion: ENERGY_TABLE_VERSION,
        measures,
    };
}

/**
 * Estimated tokens each measure saved over the last `days` days (today included), read from the
 * tracking counters written by recordLedgerStatistics. Never throws for data reasons: on a
 * database error it logs and returns zeros.
 */
export async function readSavings(input: { days: number; agentId?: string }): Promise<SessionOptimizationSavings> {
    const days = clampDays(input.days);
    const byMeasure = new Map<string, number>();
    let inputTokens = 0;
    let utilityCalls = 0;
    let energy = NO_ENERGY;
    try {
        const { db } = await postgresClient();
        const since = periodStart(days);

        let saved = db("tracking")
            .where({ name: SAVED_TOKENS_STATISTIC })
            .where("createdAt", ">=", since)
            .select("label")
            .sum({ total: "total" })
            .groupBy("label");
        if (input.agentId) {
            const prefix = `${input.agentId}:`;
            saved = saved.whereRaw("starts_with(label, ?)", [prefix]);
        }
        const rows = (await saved) as { label: string; total?: string | number | null }[];
        for (const row of rows) {
            const label = String(row.label ?? "");
            const cut = label.lastIndexOf(":");
            if (cut < 0) continue;
            const measure = label.slice(cut + 1);
            byMeasure.set(measure, (byMeasure.get(measure) ?? 0) + (Number(row.total) || 0));
        }

        let inputQuery = db("tracking")
            .where({ name: INPUT_TOKENS_STATISTIC })
            .where("createdAt", ">=", since);
        if (input.agentId) inputQuery = inputQuery.where({ label: input.agentId });
        const row = (await inputQuery.sum({ total: "total" }).first()) as { total?: string | number | null } | undefined;
        inputTokens = Math.max(0, Number(row?.total) || 0);

        let callsQuery = db("tracking")
            .where({ name: UTILITY_CALLS_STATISTIC })
            .where("createdAt", ">=", since);
        if (input.agentId) callsQuery = callsQuery.where({ label: input.agentId });
        const callsRow = (await callsQuery.sum({ total: "total" }).first()) as { total?: string | number | null } | undefined;
        utilityCalls = Math.max(0, Math.floor(Number(callsRow?.total) || 0));

        // The estimate is its own concern: a failure here leaves the token figures intact.
        try {
            if (sessionOptimizationLicensed()) {
                let energyQuery = db("tracking")
                    .whereIn("name", [ENERGY_LOW_STATISTIC, ENERGY_HIGH_STATISTIC])
                    .where("createdAt", ">=", since)
                    .select("name")
                    .sum({ total: "total" })
                    .groupBy("name");
                if (input.agentId) energyQuery = energyQuery.whereRaw("starts_with(label, ?)", [`${input.agentId}:`]);
                const energyRows = (await energyQuery) as { name: string; total?: string | number | null }[];
                const sumOf = (name: string) =>
                    energyRows
                        .filter((r) => r.name === name)
                        .reduce((sum, r) => sum + Math.max(0, Number(r.total) || 0), 0);
                energy = { lowWh: sumOf(ENERGY_LOW_STATISTIC) / 1000, highWh: sumOf(ENERGY_HIGH_STATISTIC) / 1000 };
            }
        } catch (err) {
            console.error("[EXULU] session optimization energy read failed", err);
            energy = NO_ENERGY;
        }
    } catch (err) {
        console.error("[EXULU] session optimization savings failed", err);
        return assemble(days, 0, 0, new Map());
    }
    return assemble(days, inputTokens, utilityCalls, byMeasure, energy);
}
