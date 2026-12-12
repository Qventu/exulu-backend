import { DEFAULT_MEASURES, parseMeasureValues, type MeasureValues } from "./measures";

export type InstanceSetting = { enabled: boolean; measures: Partial<MeasureValues> };
export type AgentSetting =
    | null
    | { mode: "excluded" }
    | { mode: "own"; measures: Partial<MeasureValues> };
export type ResolvedOptimization = {
    enabled: boolean;
    measures: Readonly<MeasureValues>;
    source: "off" | "instance" | "agent";
};

export const OPTIMIZATION_OFF: Readonly<ResolvedOptimization> = Object.freeze({
    enabled: false,
    measures: DEFAULT_MEASURES,
    source: "off" as const,
});

/** A json column may arrive as a parsed object or as text; anything else is unusable. */
function toRecord(raw: unknown): Record<string, unknown> | null {
    let value = raw;
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        } catch {
            return null;
        }
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
}

export function parseInstanceSetting(raw: unknown): InstanceSetting {
    const record = toRecord(raw);
    if (!record) return { enabled: false, measures: {} };
    return { enabled: record.enabled === true, measures: parseMeasureValues(record.measures) };
}

export function parseAgentSetting(raw: unknown): AgentSetting {
    const record = toRecord(raw);
    if (!record) return null;
    if (record.mode === "excluded") return { mode: "excluded" };
    if (record.mode === "own" && toRecord(record.measures)) {
        return { mode: "own", measures: parseMeasureValues(record.measures) };
    }
    return null;
}

export function resolveOptimization(input: {
    licensed: boolean;
    instance: InstanceSetting;
    agent: AgentSetting;
}): ResolvedOptimization {
    const { licensed, instance, agent } = input;
    if (!licensed) return OPTIMIZATION_OFF;
    if (agent?.mode === "excluded") return OPTIMIZATION_OFF;

    const withInstance: MeasureValues = { ...DEFAULT_MEASURES, ...instance.measures };
    if (agent?.mode === "own") {
        return { enabled: true, measures: { ...withInstance, ...agent.measures }, source: "agent" };
    }
    return { enabled: instance.enabled, measures: withInstance, source: instance.enabled ? "instance" : "off" };
}
