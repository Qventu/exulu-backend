import type { UIMessage } from "ai";

export const TURN_CONTEXT_OPEN = "<turn-context>";
export const TURN_CONTEXT_CLOSE = "</turn-context>";

const HEADER =
    "This block describes the moment this message was sent. Only the block on the latest message is current; ignore the ones on earlier messages.";

/**
 * Builds the volatile, per-turn content that used to live in the system prompt, so the system
 * prompt stays byte-stable across turns. The time is given to the minute (UTC) so two builds
 * within the same minute are identical.
 */
export function buildTurnContext(input: {
    now: Date;
    memoryContext?: string;
    fileListing?: string;
    answerLanguage?: string;
}): string {
    const iso = input.now.toISOString();
    const date = iso.slice(0, 10);
    const time = iso.slice(11, 16);

    const sections = [
        "IMPORTANT: \n\n The current date is " +
            date +
            " and the current time is " +
            time +
            " UTC. If the user does not explicitly provide the current date, for examle when saying ' this weekend', you should assume they are talking with the current date in mind as a reference.",
        input.memoryContext,
        input.fileListing,
        input.answerLanguage,
    ].filter((s): s is string => typeof s === "string" && s.length > 0);

    return [TURN_CONTEXT_OPEN, HEADER, ...sections, TURN_CONTEXT_CLOSE].join("\n\n");
}

/**
 * Returns the messages with each user message's stored turn context prepended as a text part.
 * Never mutates the input; messages that need no change are returned by reference.
 */
export function withTurnContext(messages: UIMessage[]): UIMessage[] {
    return messages.map((message) => {
        if (message.role !== "user") return message;
        const block = (message.metadata as { turnContext?: unknown } | undefined)?.turnContext;
        if (typeof block !== "string" || block.length === 0) return message;
        return { ...message, parts: [{ type: "text", text: block }, ...message.parts] };
    });
}

/**
 * Returns the messages with `block` stored as `metadata.turnContext` on the final message, when
 * that message is a user message (the one this turn sends). A turn whose final message is not a
 * user message (an approval continuation ends on the assistant message) gets no new block: earlier
 * user messages keep the block stored with them. Never mutates the input.
 */
export function attachTurnContext(messages: UIMessage[], block: string): UIMessage[] {
    const last = messages[messages.length - 1];
    if (!last || last.role !== "user") return messages;
    const metadata = (last.metadata && typeof last.metadata === "object" ? last.metadata : {}) as Record<string, unknown>;
    return [...messages.slice(0, -1), { ...last, metadata: { ...metadata, turnContext: block } }];
}
