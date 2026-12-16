import { MockLanguageModelV3 } from "ai/test";
import { generateSuggestions } from "@SRC/exulu/suggestions";
import { microCall, microCallProviderOptions } from "@EE/agentic-retrieval/pipeline/micro-call";
import { withUtilityFallback, resolveUtilityModel, utilityModelId, UTILITY_CALLS_STATISTIC } from "./utility-model";
import { DEFAULT_MEASURES } from "./measures";
import { OPTIMIZATION_OFF, type ResolvedOptimization } from "./resolve";

const on = (utility_model: string): ResolvedOptimization => ({
    enabled: true,
    source: "instance",
    measures: { ...DEFAULT_MEASURES, utility_model },
});

describe("utilityModelId", () => {
    it("is undefined when the optimization is off, even if a model is stored", () => {
        expect(utilityModelId({ ...OPTIMIZATION_OFF, measures: { ...DEFAULT_MEASURES, utility_model: "cheap" } })).toBeUndefined();
    });
    it("is undefined when on with an empty or blank id", () => {
        expect(utilityModelId(on(""))).toBeUndefined();
        expect(utilityModelId(on("   "))).toBeUndefined();
    });
    it("is the trimmed id when on", () => {
        expect(utilityModelId(on(" gemini-flash "))).toBe("gemini-flash");
    });
});

describe("resolveUtilityModel", () => {
    it("keeps the fallback and does not resolve without an id", async () => {
        const resolve = jest.fn();
        expect(await resolveUtilityModel({ modelId: undefined, fallback: "own", resolve })).toEqual({ model: "own", moved: false });
        expect(resolve).not.toHaveBeenCalled();
    });
    it("returns the resolved model as moved", async () => {
        const resolve = jest.fn(async (id: string) => `model:${id}`);
        expect(await resolveUtilityModel({ modelId: "cheap", fallback: "own", resolve })).toEqual({ model: "model:cheap", moved: true });
        expect(resolve).toHaveBeenCalledWith("cheap");
    });
    it("falls back with one warning that carries the model id and error name, never the user, payload or message", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        const resolve = jest.fn(async () => {
            throw Object.assign(new Error("denied for jane@example.com"), { user: { email: "jane@example.com" }, payload: "secret question text" });
        });
        expect(await resolveUtilityModel({ modelId: "cheap", fallback: "own", resolve })).toEqual({ model: "own", moved: false });
        expect(warn).toHaveBeenCalledTimes(1);
        const logged = JSON.stringify(warn.mock.calls[0]);
        expect(logged).toContain("cheap");
        expect(logged).toContain("Error");
        expect(logged).not.toContain("denied");
        expect(logged).not.toContain("jane@example.com");
        expect(logged).not.toContain("secret question text");
        warn.mockRestore();
    });
});

it("the tracking name is the agreed one", () => {
    expect(UTILITY_CALLS_STATISTIC).toBe("optimization_utility_calls");
});

describe("withUtilityFallback", () => {
    const okResult = (text: string) => ({
        content: [{ type: "text" as const, text }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
    });
    const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }];
    const good = (text: string) => new MockLanguageModelV3({ modelId: text, doGenerate: async () => okResult(text) as never });
    const bad = () =>
        new MockLanguageModelV3({
            modelId: "dead-model",
            doGenerate: async () => {
                throw new Error("unknown model");
            },
            doStream: async () => {
                throw new Error("unknown model");
            },
        });

    it("counts one per successful provider request and passes the result through", async () => {
        const utility = good("cheap");
        const fallback = good("own");
        const onMoved = jest.fn();
        const wrapped = withUtilityFallback({ utility, fallback, onMoved }) as MockLanguageModelV3;
        const r1 = await wrapped.doGenerate({ prompt } as never);
        await wrapped.doGenerate({ prompt } as never);
        expect(onMoved).toHaveBeenCalledTimes(2);
        expect(utility.doGenerateCalls).toHaveLength(2);
        expect(fallback.doGenerateCalls).toHaveLength(0);
        expect(r1.content).toEqual(okResult("cheap").content);
    });

    it("a failing utility call runs on the fallback, counts 0, warns once and skips the utility model afterwards", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        const utility = bad();
        const fallback = good("own");
        const onMoved = jest.fn();
        const wrapped = withUtilityFallback({ utility, fallback, onMoved }) as MockLanguageModelV3;
        const r1 = await wrapped.doGenerate({ prompt } as never);
        await wrapped.doGenerate({ prompt } as never);
        expect(r1.content).toEqual(okResult("own").content);
        expect(onMoved).not.toHaveBeenCalled();
        expect(utility.doGenerateCalls).toHaveLength(1);
        expect(fallback.doGenerateCalls).toHaveLength(2);
        expect(warn).toHaveBeenCalledTimes(1);
        const logged = JSON.stringify(warn.mock.calls[0]);
        expect(logged).toContain("dead-model");
        expect(logged).not.toContain("unknown model");
        warn.mockRestore();
    });

    it("the failover warning carries model id, error name and numeric status code, never the message", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        const utility = new MockLanguageModelV3({
            modelId: "dead-model",
            doGenerate: async () => {
                throw Object.assign(new Error("rejected: tags user=jane@example.com team=finance"), { statusCode: 429 });
            },
        });
        const wrapped = withUtilityFallback({ utility, fallback: good("own"), onMoved: () => {} }) as MockLanguageModelV3;
        await wrapped.doGenerate({ prompt } as never);
        expect(warn).toHaveBeenCalledTimes(1);
        const logged = JSON.stringify(warn.mock.calls[0]);
        expect(logged).toContain("dead-model");
        expect(logged).toContain("429");
        expect(logged).not.toContain("jane@example.com");
        expect(logged).not.toContain("finance");
        warn.mockRestore();
    });

    describe("provider options on the fallback (through the real microCall)", () => {
        const rewrite = <P extends object>(chatModel: MockLanguageModelV3) =>
            ((params: P) => ({ ...params, providerOptions: microCallProviderOptions(chatModel) })) as <Q extends object>(p: Q) => Q;
        const failing = (modelId: string) =>
            new MockLanguageModelV3({
                modelId,
                doGenerate: async () => {
                    throw new Error("boom");
                },
            });
        const disable = { litellm: { reasoningEffort: "disable" } };

        it("a Gemini utility model that fails does not leak its reasoning option to a non-Gemini fallback", async () => {
            const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
            const utility = failing("gemini-2.5-flash");
            const fallback = good("claude-sonnet");
            const model = withUtilityFallback({ utility, fallback, onMoved: () => {}, fallbackParams: rewrite(fallback) });
            await microCall({ model, prompt: "hi", maxAttempts: 1 });
            expect(utility.doGenerateCalls[0].providerOptions).toEqual(disable);
            expect(fallback.doGenerateCalls).toHaveLength(1);
            expect(fallback.doGenerateCalls[0].providerOptions).toBeUndefined();
            // a later call goes straight to the fallback and is rewritten too
            await microCall({ model, prompt: "again", maxAttempts: 1 });
            expect(fallback.doGenerateCalls).toHaveLength(2);
            expect(fallback.doGenerateCalls[1].providerOptions).toBeUndefined();
            warn.mockRestore();
        });

        it("a non-Gemini utility model that fails gives a Gemini 3 fallback its reasoning option", async () => {
            const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
            const utility = failing("claude-haiku");
            const fallback = good("gemini-3-pro-preview");
            const model = withUtilityFallback({ utility, fallback, onMoved: () => {}, fallbackParams: rewrite(fallback) });
            await microCall({ model, prompt: "hi", maxAttempts: 1 });
            expect(utility.doGenerateCalls[0].providerOptions).toBeUndefined();
            expect(fallback.doGenerateCalls[0].providerOptions).toEqual(disable);
            warn.mockRestore();
        });
    });

    it("a failing stream request falls back too", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        const fallback = new MockLanguageModelV3({
            doStream: async () => ({ stream: new ReadableStream() }) as never,
        });
        const onMoved = jest.fn();
        const wrapped = withUtilityFallback({ utility: bad(), fallback, onMoved }) as MockLanguageModelV3;
        await wrapped.doStream({ prompt } as never);
        expect(fallback.doStreamCalls).toHaveLength(1);
        expect(onMoved).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    it("returns the fallback for a string model id, uncounted", () => {
        expect(withUtilityFallback({ utility: "x" as never, fallback: "own" as never, onMoved: () => {} })).toBe("own");
    });

    describe("follow-up suggestions on the wrapped model", () => {
        const suggestionResult = (list: string[]) => ({
            content: [{ type: "tool-call" as const, toolCallId: "1", toolName: "submit_suggestions", input: JSON.stringify({ suggestions: list }) }],
            finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
            usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
            warnings: [],
        });
        const suggModel = (list: string[]) => new MockLanguageModelV3({ doGenerate: async () => suggestionResult(list) as never });
        const messages = [{ id: "m", role: "user", parts: [{ type: "text", text: "hello" }] }] as never;

        it("success: suggestions come from the utility model and one call counts", async () => {
            const onMoved = jest.fn();
            const model = withUtilityFallback({ utility: suggModel(["from utility"]), fallback: suggModel(["from agent"]), onMoved });
            const { suggestions } = await generateSuggestions({ languageModel: model, messages });
            expect(suggestions).toEqual(["from utility"]);
            expect(onMoved).toHaveBeenCalledTimes(1);
        });

        it("a utility model that rejects at call time still yields the agent model's suggestions and counts 0", async () => {
            const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
            const onMoved = jest.fn();
            const model = withUtilityFallback({ utility: bad(), fallback: suggModel(["from agent"]), onMoved });
            const { suggestions } = await generateSuggestions({ languageModel: model, messages });
            expect(suggestions).toEqual(["from agent"]);
            expect(onMoved).not.toHaveBeenCalled();
            warn.mockRestore();
        });
    });
});
