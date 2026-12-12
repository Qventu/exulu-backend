import { postgresClient } from "@SRC/postgres/client";
import { STATISTICS_TYPE_ENUM } from "@EXULU_TYPES/enums/statistics.ts";
import { ALWAYS_ON_MEASURES, SWITCHABLE_MEASURES } from "./measures";

export type SessionOptimizationSaving = { measure: string; tokens: number; alwaysOn: boolean };
export type SessionOptimizationSavings = {
    days: number;
    inputTokens: number;
    savedTokens: number;
    savedShare: number;
    measures: SessionOptimizationSaving[];
};

const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;
const MS_PER_DAY = 86_400_000;

export const SAVED_TOKENS_STATISTIC = "optimization_saved_tokens";

function clampDays(days: number | undefined | null): number {
    if (typeof days !== "number" || !Number.isFinite(days)) return DEFAULT_DAYS;
    return Math.min(MAX_DAYS, Math.max(1, Math.floor(days)));
}

/** The first day of the period, as YYYY-MM-DD in UTC: the same day arithmetic updateStatistic writes with. */
function periodStart(days: number): string {
    return new Date(Date.now() - (days - 1) * MS_PER_DAY).toISOString().split("T")[0] as string;
}

function assemble(days: number, inputTokens: number, byMeasure: Map<string, number>): SessionOptimizationSavings {
    const known: string[] = [...SWITCHABLE_MEASURES, ...ALWAYS_ON_MEASURES];
    const extra = [...byMeasure.keys()].filter((m) => !known.includes(m)).sort();
    const alwaysOn = (m: string) => (ALWAYS_ON_MEASURES as readonly string[]).includes(m);
    const measures = [...known, ...extra].map((measure) => ({
        measure,
        tokens: byMeasure.get(measure) ?? 0,
        alwaysOn: alwaysOn(measure),
    }));
    const savedTokens = measures.reduce((sum, m) => sum + m.tokens, 0);
    const denominator = savedTokens + inputTokens;
    return {
        days,
        inputTokens,
        savedTokens,
        savedShare: denominator > 0 ? savedTokens / denominator : 0,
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
            saved = saved.whereRaw("left(label, ?) = ?", [prefix.length, prefix]);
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
            .where({ name: "inputTokens", type: STATISTICS_TYPE_ENUM.AGENT_RUN })
            .where("createdAt", ">=", since);
        let lookedUp = true;
        if (input.agentId) {
            const agent: { name?: string } | undefined = await db("agents")
                .where({ id: input.agentId })
                .select("name")
                .first();
            if (agent?.name) inputQuery = inputQuery.where({ label: agent.name });
            else lookedUp = false;
        }
        if (lookedUp) {
            const row = (await inputQuery.sum({ total: "total" }).first()) as
                | { total?: string | number | null }
                | undefined;
            inputTokens = Number(row?.total) || 0;
        }
    } catch (err) {
        console.error("[EXULU] session optimization savings failed", err);
        return assemble(days, 0, new Map());
    }
    return assemble(days, inputTokens, byMeasure);
}
