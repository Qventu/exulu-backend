import { postgresClient } from "@SRC/postgres/client";
import { CAP_RANGE, TURNS_RANGE, DEFAULT_MEASURES, type MeasureValues } from "./measures";
import { parseInstanceSetting, type InstanceSetting } from "./resolve";
import { sessionOptimizationLicensed } from "./licence";

export const SESSION_OPTIMIZATION_KEY = "session_optimization";

const NEUTRAL = (): InstanceSetting => ({ enabled: false, measures: {} });

/** Never throws: a failed or unreadable read degrades to "off, no stored measures". */
export async function getInstanceSetting(): Promise<InstanceSetting> {
    try {
        const { db } = await postgresClient();
        const row = await db
            .from("platform_configurations")
            .where({ config_key: SESSION_OPTIMIZATION_KEY })
            .first();
        return parseInstanceSetting(row?.config_value);
    } catch (err) {
        console.warn("[EXULU] Could not read the session optimization setting:", (err as Error).message);
        return NEUTRAL();
    }
}

/** Merges over what is stored: `enabled` only when given, `measures` key by key. */
export async function saveInstanceSetting(patch: {
    enabled?: boolean;
    measures?: Partial<MeasureValues>;
}): Promise<InstanceSetting> {
    const { db } = await postgresClient();
    const row = await db
        .from("platform_configurations")
        .where({ config_key: SESSION_OPTIMIZATION_KEY })
        .first();
    const current = parseInstanceSetting(row?.config_value);
    const next: InstanceSetting = {
        enabled: patch.enabled ?? current.enabled,
        measures: { ...current.measures, ...(patch.measures ?? {}) },
    };
    const value = JSON.stringify(next);
    await db
        .from("platform_configurations")
        .insert({
            config_key: SESSION_OPTIMIZATION_KEY,
            config_value: value,
            description: "Instance-wide session optimization switch and measure values",
        })
        .onConflict("config_key")
        .merge({ config_value: value });
    return next;
}

/** Payload shared by the sessionOptimizationSettings query and its mutation. */
export async function buildSessionOptimizationInfo() {
    const stored = await getInstanceSetting();
    return {
        licensed: sessionOptimizationLicensed(),
        enabled: stored.enabled,
        measures: { ...DEFAULT_MEASURES, ...stored.measures },
        capRange: CAP_RANGE,
        turnsRange: TURNS_RANGE,
    };
}
