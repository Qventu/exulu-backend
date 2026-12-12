// The two request layouts the replay compares. Both arms get the same inputs a fixture can
// reproduce (agent instructions, the recorded time, the prefetch-recalled memories, the
// context-citation block when a context search ran, the answer-language line when the agent
// data gives one) and the same messages; they differ only in where the volatile content sits
// and in whether search output is slimmed. Neither arm reproduces the skills listing, the
// session-files paragraph and listing, the personal prompt or the tool definitions: a fixture
// does not have them. Both end like the chat path's last step: tool history flattened to
// prose, no tools declared, the final-answer instruction last.
import { convertToModelMessages, type ModelMessage, type UIMessage } from "ai";
import type { Fixture } from "./fixture";
import { isContextSearchPart } from "./fixture";
import {
    APPROVAL_GUARDRAIL,
    CONTEXT_CITATION_BLOCK,
    DEFAULT_INSTRUCTIONS,
    buildSystemPrompt,
} from "../../src/exulu/system-prompt";
import { buildTurnContext, withTurnContext } from "../../src/exulu/turn-context";
import { finalAnswerGuard } from "../../src/exulu/resolve-max-steps";
import { buildMemoryPromptBlock, type RecalledMemory } from "../../src/exulu/memory/recall-collector";
import { previousUserTexts } from "../../src/exulu/memory/recall-query";
import { responseLanguageInstruction } from "../../src/exulu/response-language";
import { sanitizeAuthPayloadsInUiMessages } from "../../src/exulu/auth/sanitize-ui-messages";
import { slimRetrievalOutput } from "../../ee/agentic-retrieval/model-output";

export type ArmRequest = { system: string; messages: ModelMessage[] };
export type Arm = { id: string; build(fixture: Fixture): Promise<ArmRequest> };

/** What a fixture can reproduce of the request, shared by both arms. */
type ReplayInputs = {
    instructions: string;
    askedAt: Date;
    memoryBlock: string;
    contextCitation: boolean;
    answerLanguage: string;
};

/**
 * Only memories recalled up front ("prefetch") were in the prompt; the ones a knowledge search
 * or a follow-up found reached the model through tool output, which the history already holds.
 */
function prefetchMemoryBlock(recalled: unknown[] | undefined): string {
    const memories = (recalled ?? []).filter(
        (m): m is RecalledMemory =>
            !!m && typeof m === "object" && typeof (m as RecalledMemory).id === "string" && ((m as RecalledMemory).source ?? "prefetch") === "prefetch",
    );
    return buildMemoryPromptBlock(memories);
}

function replayInputs(fixture: Fixture): ReplayInputs {
    const searched = [...fixture.history.flatMap((m) => m.parts as unknown[]), ...fixture.turnToolParts].some(isContextSearchPart);
    const current = (fixture.userMessage.parts as { type: string; text?: string }[])
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text!)
        .join("\n");
    return {
        instructions: fixture.agent.instructions,
        askedAt: new Date(fixture.askedAt),
        memoryBlock: prefetchMemoryBlock(fixture.recalledMemories),
        contextCitation: searched,
        answerLanguage: responseLanguageInstruction({
            agent: fixture.agent,
            current,
            previousUserTexts: previousUserTexts([...fixture.history, fixture.userMessage]),
        }),
    };
}

/**
 * A stored file part points at a signed URL that has long expired and was turned into text or
 * an image by the chat path at the time; the replay cannot repeat that, so both arms get a note.
 */
function replaceFileParts(message: UIMessage): UIMessage {
    if (!message.parts.some((p) => p.type === "file")) return message;
    return {
        ...message,
        parts: message.parts.map((p) =>
            p.type === "file"
                ? { type: "text" as const, text: `[attached file: ${(p as { filename?: string }).filename || (p as { mediaType?: string }).mediaType || "file"}]` }
                : p,
        ),
    };
}

/** Stage 1's search-output slimming, applied to stored parts the way toModelOutput applies it live. */
function slimSearchParts(message: UIMessage): UIMessage {
    if (message.role !== "assistant" || !message.parts.some(isContextSearchPart)) return message;
    return { ...message, parts: message.parts.map((p) => slimSearchPart(p) as typeof p) };
}

function slimSearchPart(part: unknown): unknown {
    if (!isContextSearchPart(part)) return part;
    const output = (part as { output?: unknown }).output;
    const result = output && typeof output === "object" ? (output as { result?: unknown }).result : undefined;
    if (typeof result !== "string") return part;
    const { text } = slimRetrievalOutput(result);
    if (text === result) return part;
    // A string output becomes a text tool result, as the live toModelOutput returns it.
    return { ...(part as object), output: text };
}

/** The conversation the model answers: history, the cut question, the cut turn's tool calls. */
function replayMessages(fixture: Fixture, slim: boolean): UIMessage[] {
    const turn: UIMessage[] = fixture.turnToolParts.length
        ? [{ id: "replay-turn", role: "assistant", parts: fixture.turnToolParts as UIMessage["parts"] }]
        : [];
    const messages = [...fixture.history, fixture.userMessage, ...turn].map(replaceFileParts);
    return slim ? messages.map(slimSearchParts) : messages;
}

/**
 * Same steps as the chat path: scrub auth payloads, convert, then the final-answer guard's last
 * step, which flattens tool history to prose and appends the answer-now instruction.
 */
async function finalAnswerMessages(messages: UIMessage[]): Promise<ModelMessage[]> {
    const model = await convertToModelMessages(sanitizeAuthPayloadsInUiMessages(messages), { ignoreIncompleteToolCalls: true });
    const lastStep = finalAnswerGuard(1)({ stepNumber: 0, messages: model });
    return (lastStep?.messages ?? model) as ModelMessage[];
}

// ---------------------------------------------------------------------------------------------
// FROZEN pre-Stage-1 layout (generate-stream.ts at 61e1023b). Do not update this to follow
// src/: it is the baseline the replay measures against. The static pieces it shares with the
// new prompt (default instructions, approval guardrail, citation block) were moved into
// system-prompt.ts unchanged, so they are imported; only the clock sentence and the order live
// here. The old clock used the process locale and timezone; the replay pins en-US and UTC so
// the output does not depend on the machine.
// ---------------------------------------------------------------------------------------------

export const LEGACY_CLOCK_PREFIX = "IMPORTANT: \n\n The current date is ";

function legacyClock(at: Date): string {
    return (
        LEGACY_CLOCK_PREFIX +
        at.toLocaleDateString("en-US", { timeZone: "UTC" }) +
        " and the current time is " +
        at.toLocaleTimeString("en-US", { timeZone: "UTC" }) +
        ". If the user does not explicitly provide the current date, for examle when saying ' this weekend', you should assume they are talking with the current date in mind as a reference."
    );
}

/** Old order: instructions, clock, memory, (skills, session files), guardrails, citation, language last. */
function legacySystemPrompt(inputs: ReplayInputs): string {
    let system = inputs.instructions || DEFAULT_INSTRUCTIONS;
    system += "\n\n" + legacyClock(inputs.askedAt);
    if (inputs.memoryBlock) system += "\n\n" + inputs.memoryBlock;
    system += "\n\n" + APPROVAL_GUARDRAIL;
    if (inputs.contextCitation) system += "\n\n" + CONTEXT_CITATION_BLOCK;
    if (inputs.answerLanguage) system += "\n\n" + inputs.answerLanguage;
    return system;
}

const today: Arm = {
    id: "today",
    async build(fixture) {
        const inputs = replayInputs(fixture);
        return {
            system: legacySystemPrompt(inputs),
            // No turn context: a block stored on a history message is not rendered in this layout.
            messages: await finalAnswerMessages(replayMessages(fixture, false)),
        };
    },
};

// ---------------------------------------------------------------------------------------------
// Stage 1 layout: stable system prompt, volatile content in the turn context on the cut user
// message, search output slimmed in history and in the cut turn.
// ---------------------------------------------------------------------------------------------

const stage1: Arm = {
    id: "stage1",
    async build(fixture) {
        const inputs = replayInputs(fixture);
        const system = buildSystemPrompt({
            instructions: inputs.instructions,
            approvalGuardrail: APPROVAL_GUARDRAIL,
            contextCitationBlock: inputs.contextCitation ? CONTEXT_CITATION_BLOCK : undefined,
        });
        const block = buildTurnContext({
            now: inputs.askedAt,
            memoryContext: inputs.memoryBlock || undefined,
            answerLanguage: inputs.answerLanguage || undefined,
        });
        // The cut user message sits right after the history (replayMessages keeps that order).
        const questionIndex = fixture.history.length;
        const messages = replayMessages(fixture, true).map((m, i) =>
            i === questionIndex ? { ...m, metadata: { ...((m.metadata as object | undefined) ?? {}), turnContext: block } } : m,
        );
        return { system, messages: await finalAnswerMessages(withTurnContext(messages)) };
    },
};

export const ARMS: Record<"today" | "stage1", Arm> = { today, stage1 };
