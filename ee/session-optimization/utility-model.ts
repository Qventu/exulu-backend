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

/** Tracking name for auxiliary calls moved onto the utility model; the label is the agent id. */
export const UTILITY_CALLS_STATISTIC = "optimization_utility_calls";

/**
 * The utility model with the agent's own model behind it. resolveModel does not reject an unknown or
 * forbidden id, so a bad utility model only fails when it is called. The first rejected
 * doGenerate/doStream logs ONE warning (model id and error message only), runs the same call on the
 * fallback, and every later call goes straight to the fallback. `onMoved` fires only after the utility
 * model's call resolved, so failed requests are never counted as moved.
 * Not handled: a stream that errors after it has started.
 * A string model id cannot be wrapped; the fallback is returned then, uncounted.
 */
export function withUtilityFallback(input: {
    utility: LanguageModel;
    fallback: LanguageModel;
    onMoved: () => void;
}): LanguageModel {
    const { utility, fallback, onMoved } = input;
    if (typeof utility === "string" || typeof fallback === "string") return fallback;
    const fb = fallback as unknown as {
        doGenerate: (params: unknown) => Promise<unknown>;
        doStream: (params: unknown) => Promise<unknown>;
    };
    let failed = false;
    const failOver = (err: unknown) => {
        failed = true;
        console.warn(
            `[EXULU] utility model "${(utility as { modelId?: string }).modelId ?? "unknown"}" failed, using the agent model instead:`,
            err instanceof Error ? err.message : "unknown error",
        );
    };
    return wrapLanguageModel({
        model: utility as never,
        middleware: {
            specificationVersion: "v3",
            wrapGenerate: async ({ doGenerate, params }) => {
                if (failed) return (await fb.doGenerate(params)) as never;
                try {
                    const result = await doGenerate();
                    onMoved();
                    return result;
                } catch (err) {
                    failOver(err);
                    return (await fb.doGenerate(params)) as never;
                }
            },
            wrapStream: async ({ doStream, params }) => {
                if (failed) return (await fb.doStream(params)) as never;
                try {
                    const result = await doStream();
                    onMoved();
                    return result;
                } catch (err) {
                    failOver(err);
                    return (await fb.doStream(params)) as never;
                }
            },
        },
    }) as LanguageModel;
}
