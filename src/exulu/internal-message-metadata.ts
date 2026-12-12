import type { UIMessage } from "ai";

/**
 * Message metadata that is stored for the model and must never leave the server.
 *
 * `turnContext` (turn-context.ts) holds the turn's memory recall block and the session-file
 * listing. It stays stored on the row because later turns replay it byte for byte, but the
 * memory recall in it is exactly what memory/recalled-metadata.ts withholds from guests, so every
 * path that hands stored messages to a caller outside the process removes it on the way out.
 */
const INTERNAL_METADATA_KEYS = ["turnContext"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const hasInternalMetadata = (metadata: unknown): metadata is Record<string, unknown> =>
    isRecord(metadata) && INTERNAL_METADATA_KEYS.some((key) => key in metadata);

const withoutInternalKeys = (metadata: Record<string, unknown>): Record<string, unknown> => {
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(metadata)) {
        if (!(INTERNAL_METADATA_KEYS as readonly string[]).includes(key)) rest[key] = value;
    }
    return rest;
};

/**
 * Takes the stored `content` JSON string of an `agent_messages` row and returns it without the
 * internal metadata. Content that does not parse, or that carries none of it, is returned as the
 * same string; otherwise the result is the JSON round trip of the message minus those keys.
 */
export function stripInternalMessageMetadata(content: string): string {
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch {
        return content;
    }
    if (!isRecord(parsed) || !hasInternalMetadata(parsed.metadata)) return content;
    // Spreading keeps `metadata` at its original key position.
    return JSON.stringify({ ...parsed, metadata: withoutInternalKeys(parsed.metadata) });
}

/**
 * The same, for messages already parsed (a routine run's transcript, which is written to
 * job_results and returned to callers). Never mutates the input; messages without internal
 * metadata are returned by reference.
 */
export function withoutInternalMessageMetadata<M extends UIMessage>(messages: M[]): M[] {
    return messages.map((message) =>
        hasInternalMetadata(message.metadata)
            ? { ...message, metadata: withoutInternalKeys(message.metadata) }
            : message,
    );
}
