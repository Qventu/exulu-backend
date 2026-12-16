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
import { buildMemoryPromptBlock, type RecalledMemory } from "../../src/exulu/memory/memory-prompt";
import { previousUserTexts } from "../../src/exulu/memory/recall-query";
import { responseLanguageInstruction } from "../../src/exulu/response-language";
import { sanitizeAuthPayloadsInUiMessages } from "../../src/exulu/auth/sanitize-ui-messages";
import { slimRetrievalOutput } from "../../ee/agentic-retrieval/model-output";
import { dedupeSearchHits } from "../../ee/session-optimization/dedupe-search-hits";
import { collapseOldToolOutputs } from "../../ee/session-optimization/collapse-old-tool-outputs";
import { DEFAULT_MEASURES } from "../../ee/session-optimization/measures";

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

const userText = (message: UIMessage): string =>
    (message.parts as { type: string; text?: string }[])
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text!)
        .join("\n");

/** The answer-language line for the user message that ends `conversation`, as the chat path derives it. */
const answerLanguageFor = (fixture: Fixture, conversation: UIMessage[]): string =>
    responseLanguageInstruction({
        agent: fixture.agent,
        current: userText(conversation[conversation.length - 1]!),
        previousUserTexts: previousUserTexts(conversation),
    });

function replayInputs(fixture: Fixture): ReplayInputs {
    const searched = [...fixture.history.flatMap((m) => m.parts as unknown[]), ...fixture.turnToolParts].some(isContextSearchPart);
    return {
        instructions: fixture.agent.instructions,
        askedAt: new Date(fixture.askedAt),
        memoryBlock: prefetchMemoryBlock(fixture.recalledMemories),
        contextCitation: searched,
        answerLanguage: answerLanguageFor(fixture, [...fixture.history, fixture.userMessage]),
    };
}

const storedTurnContext = (message: UIMessage): unknown => (message.metadata as { turnContext?: unknown } | undefined)?.turnContext;

/**
 * Stage 1 in steady state: every earlier user message carries the block built when it was
 * sent (its own time, the memories recalled for it, its own answer language). History user
 * messages recorded before Stage 1 have none, so one is built from what the fixture recorded;
 * a stored block is kept as is, and a message without a recorded time gets none.
 */
function withHistoryTurnContexts(fixture: Fixture, history: UIMessage[]): UIMessage[] {
    return history.map((message, i) => {
        if (message.role !== "user") return message;
        const stored = storedTurnContext(message);
        if (typeof stored === "string" && stored.length > 0) return message;
        const time = fixture.historyTimes?.[message.id];
        if (!time) return message;
        // The memories recalled for this turn are recorded on the assistant message that answered it.
        let answeredBy: UIMessage | undefined;
        for (let j = i + 1; j < fixture.history.length && fixture.history[j]!.role !== "user"; j++) {
            if (fixture.history[j]!.role === "assistant") {
                answeredBy = fixture.history[j];
                break;
            }
        }
        const recalled = (answeredBy?.metadata as { recalledMemories?: unknown } | undefined)?.recalledMemories;
        const block = buildTurnContext({
            now: new Date(time),
            memoryContext: prefetchMemoryBlock(Array.isArray(recalled) ? recalled : undefined) || undefined,
            answerLanguage: answerLanguageFor(fixture, fixture.history.slice(0, i + 1)) || undefined,
        });
        return { ...message, metadata: { ...((message.metadata as object | undefined) ?? {}), turnContext: block } };
    });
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
function slimSearchParts(message: UIMessage, capTokens?: number): UIMessage {
    if (message.role !== "assistant" || !message.parts.some(isContextSearchPart)) return message;
    return { ...message, parts: message.parts.map((p) => slimSearchPart(p, capTokens) as typeof p) };
}

function slimSearchPart(part: unknown, capTokens?: number): unknown {
    if (!isContextSearchPart(part)) return part;
    const output = (part as { output?: unknown }).output;
    const result = output && typeof output === "object" ? (output as { result?: unknown }).result : undefined;
    if (typeof result !== "string") return part;
    const { text } = slimRetrievalOutput(result, capTokens === undefined ? undefined : { capTokens });
    if (text === result) return part;
    // A string output becomes a text tool result, as the live toModelOutput returns it.
    return { ...(part as object), output: text };
}

/** The conversation the model answers: history, the cut question, the cut turn's tool calls. */
function replayMessages(fixture: Fixture, slim: boolean, capTokens?: number): UIMessage[] {
    const turn: UIMessage[] = fixture.turnToolParts.length
        ? [{ id: "replay-turn", role: "assistant", parts: fixture.turnToolParts as UIMessage["parts"] }]
        : [];
    const messages = [...fixture.history, fixture.userMessage, ...turn].map(replaceFileParts);
    return slim ? messages.map((m) => slimSearchParts(m, capTokens)) : messages;
}

/**
 * Same steps as the chat path: scrub auth payloads, convert, optionally the dedupe step (it needs
 * the tool-result messages, so it runs before the flattening), then the final-answer guard's last
 * step, which flattens tool history to prose and appends the answer-now instruction.
 */
async function finalAnswerMessages(messages: UIMessage[], dedupe = false, collapseTurns?: number): Promise<ModelMessage[]> {
    let model = await convertToModelMessages(sanitizeAuthPayloadsInUiMessages(messages), { ignoreIncompleteToolCalls: true });
    // Old tool outputs first, as in the production order; the dedupe step then sees the shortened results.
    if (collapseTurns !== undefined) model = collapseOldToolOutputs(model, { keepTurns: collapseTurns }).messages;
    if (dedupe) model = dedupeSearchHits(model).messages;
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
// Stage 1 layout: stable system prompt, volatile content in turn-context blocks (one per user
// message, each from its own turn; only the newest is current), search output slimmed in
// history and in the cut turn.
// ---------------------------------------------------------------------------------------------

type Stage1Options = {
    /** Cap on the tokens of one stored search result (the production cap measure). */
    capTokens?: number;
    /** The production dedupe step over the model messages. */
    dedupe?: boolean;
    /** The production old-tool-outputs step: turns kept in full (the current turn always is). */
    collapseTurns?: number;
};

async function buildStage1(fixture: Fixture, options: Stage1Options = {}): Promise<ArmRequest> {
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
    const replayed = replayMessages(fixture, true, options.capTokens);
    const messages = [
        ...withHistoryTurnContexts(fixture, replayed.slice(0, questionIndex)),
        ...replayed.slice(questionIndex).map((m, i) =>
            i === 0 ? { ...m, metadata: { ...((m.metadata as object | undefined) ?? {}), turnContext: block } } : m,
        ),
    ];
    return { system, messages: await finalAnswerMessages(withTurnContext(messages), options.dedupe, options.collapseTurns) };
}

const stage1: Arm = { id: "stage1", build: (fixture) => buildStage1(fixture) };

// ---------------------------------------------------------------------------------------------
// Stage 2a arms, all on the stage 1 request: the search-result cap (the cap acts inside the
// tool-output conversion), the dedupe step (afterwards, on the model messages), and both in the
// production order.
// ---------------------------------------------------------------------------------------------

const cap20k: Arm = { id: "cap20k", build: (fixture) => buildStage1(fixture, { capTokens: DEFAULT_MEASURES.search_result_cap_tokens }) };
const dedupe: Arm = { id: "dedupe", build: (fixture) => buildStage1(fixture, { dedupe: true }) };
const stage2a: Arm = {
    id: "stage2a",
    build: (fixture) => buildStage1(fixture, { capTokens: DEFAULT_MEASURES.search_result_cap_tokens, dedupe: true }),
};

// ---------------------------------------------------------------------------------------------
// Stage 2b arms: the dedupe arm plus shortened tool outputs of older turns, keeping the last 3
// turns (collapse3) or only the current one (collapse1).
// ---------------------------------------------------------------------------------------------

const collapse3: Arm = { id: "collapse3", build: (fixture) => buildStage1(fixture, { dedupe: true, collapseTurns: 3 }) };
const collapse1: Arm = { id: "collapse1", build: (fixture) => buildStage1(fixture, { dedupe: true, collapseTurns: 1 }) };

export const ARMS: Record<"today" | "stage1" | "cap20k" | "dedupe" | "stage2a" | "collapse3" | "collapse1", Arm> = {
    today,
    stage1,
    cap20k,
    dedupe,
    stage2a,
    collapse3,
    collapse1,
};
