import { parseMeasureValues, type MeasureValues } from "@EE/session-optimization/measures";

type RawInput = Record<string, unknown>;

/**
 * Turn the GraphQL SessionOptimizationSettingsInput into the patch saveInstanceSetting
 * merges. Omitted and null fields stay out of the patch; the cap is clamped to
 * CAP_RANGE by parseMeasureValues.
 */
export const parseSessionOptimizationInput = (
    input: RawInput | null | undefined,
): { enabled?: boolean; measures?: Partial<MeasureValues> } => {
    const patch: { enabled?: boolean; measures?: Partial<MeasureValues> } = {};
    if (!input) return patch;
    if (typeof input.enabled === "boolean") patch.enabled = input.enabled;
    if (input.measures) patch.measures = parseMeasureValues(input.measures);
    return patch;
};
