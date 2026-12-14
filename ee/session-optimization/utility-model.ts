import { wrapLanguageModel, type LanguageModel } from "ai";
import type { ResolvedOptimization } from "./resolve";

/** The cheaper model id auxiliary calls use, or undefined when the optimization is off or none is set. */
export function utilityModelId(optimization: ResolvedOptimization): string | undefined {
    if (!optimization.enabled) return undefined;
    const id = optimization.measures.utility_model?.trim();
    return id ? id : undefined;
}

/**
 * Resolves the optimization's utility model. Any failure (or no id) keeps the caller's own model;
 * the warning carries the model id but never the user or any content.
 */
export async function resolveUtilityModel<M>(input: {
    modelId: string | undefined;
    fallback: M;
    resolve: (modelId: string) => Promise<M>;
}): Promise<{ model: M; moved: boolean }> {
    const { modelId, fallback, resolve } = input;
    if (!modelId) return { model: fallback, moved: false };
    try {
        return { model: await resolve(modelId), moved: true };
    } catch (err) {
        console.warn(
            `[EXULU] could not resolve utility model "${modelId}", falling back to the agent model:`,
            err instanceof Error ? err.message : "unknown error",
        );
        return { model: fallback, moved: false };
    }
}

/**
 * The same model, reporting every provider request it makes (generate or stream, retries included).
 * A string model id cannot be wrapped and is returned as it is, uncounted.
 */
export function countingModel(model: LanguageModel, onCall: () => void): LanguageModel {
    if (typeof model === "string") return model;
    return wrapLanguageModel({
        model: model as never,
        middleware: {
            specificationVersion: "v3",
            wrapGenerate: async ({ doGenerate }) => {
                onCall();
                return doGenerate();
            },
            wrapStream: async ({ doStream }) => {
                onCall();
                return doStream();
            },
        },
    }) as LanguageModel;
}
