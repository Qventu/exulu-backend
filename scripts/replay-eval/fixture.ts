// A replay fixture: one recorded assistant turn, cut out of its session so a final answer
// can be regenerated from exactly what the model had before it answered. Pure functions
// only; extract-fixtures.ts is the thin database shell around them.
import path from "node:path";
import type { UIMessage } from "ai";
import { sliceHistoryAtCheckpoint } from "../../src/exulu/context-budget";

export type FixtureSet = "retrieval" | "multi-turn" | "late-turn";
export const FIXTURE_SETS: readonly FixtureSet[] = ["retrieval", "multi-turn", "late-turn"];

export type Fixture = {
    id: string; // "<instance>:<session>:<assistant message id>"
    set: FixtureSet;
    instance: string;
    /**
     * `response_language` is optional: when the extraction could read it, both arms derive the
     * answer-language line from it with the platform helper; without it neither arm has one.
     */
    agent: { id: string; name: string; instructions: string; response_language?: string | null };
    model: string;
    askedAt: string; // ISO time of the user message
    history: UIMessage[]; // everything before the cut turn's user message
    /** message id -> ISO createdAt of the stored row, for every history message that has one. */
    historyTimes?: Record<string, string>;
    userMessage: UIMessage;
    turnToolParts: unknown[]; // tool parts of the cut assistant turn, as stored
    recordedAnswer: string; // kept for reference only, never used as an arm
    recalledMemories?: unknown[];
    feedback?: 0 | 1;
};

/** One `agent_messages` row as the extraction selects it. */
export type StoredMessageRow = {
    message_id?: string | null;
    session: string;
    /** A JSON UIMessage `{ id, role, parts, metadata }`; an object when the driver parsed it. */
    content: string | object;
    model?: string | null;
    createdAt: string | Date;
};

export type FixtureMeta = {
    instance: string;
    set: FixtureSet;
    agent: Fixture["agent"];
    feedback?: 0 | 1;
};

/** A recorded answer this short is not worth regenerating and judging. */
export const MIN_ANSWER_CHARS = 200;

const CONTEXT_SEARCH = /context_search/i;
const NUL = /\u0000/g;

function stripNul(value: unknown): unknown {
    if (typeof value === "string") return value.replace(NUL, "");
    if (Array.isArray(value)) return value.map(stripNul);
    if (value && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) out[k.replace(NUL, "")] = stripNul(v);
        return out;
    }
    return value;
}

/**
 * Parse a stored message, dropping NUL characters: raw ones (invalid inside a JSON string)
 * before parsing, escaped `\u0000` ones from the parsed strings. Returns null for content that
 * is not a message rather than throwing.
 */
export function cleanStoredContent(content: string | object): UIMessage | null {
    let parsed: unknown;
    if (typeof content === "string") {
        try {
            parsed = JSON.parse(content.replace(NUL, ""));
        } catch {
            return null;
        }
    } else {
        parsed = content;
    }
    const message = stripNul(parsed) as Partial<UIMessage> | null;
    if (!message || typeof message !== "object" || Array.isArray(message)) return null;
    if (typeof message.id !== "string" || (message.role !== "user" && message.role !== "assistant" && message.role !== "system")) return null;
    if (!Array.isArray(message.parts)) return null;
    return message as UIMessage;
}

type Part = { type?: unknown; text?: unknown; toolName?: unknown };

/** Stored tool parts: `tool-<name>` and `dynamic-tool`. */
export const isToolPart = (part: unknown): boolean => {
    const type = (part as Part)?.type;
    return typeof type === "string" && (type.startsWith("tool-") || type === "dynamic-tool");
};

/** A knowledge-base search result, by tool part type (or tool name, for a dynamic tool). */
export const isContextSearchPart = (part: unknown): boolean => {
    if (!isToolPart(part)) return false;
    const p = part as Part;
    return CONTEXT_SEARCH.test(String(p.type)) || (p.type === "dynamic-tool" && CONTEXT_SEARCH.test(String(p.toolName ?? "")));
};

/** The text a message shows the user: its text parts, joined. */
export function answerText(message: UIMessage): string {
    return (message.parts as Part[])
        .filter((p) => p?.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("");
}

const hasLongAnswer = (message: UIMessage) => answerText(message).length > MIN_ANSWER_CHARS;
const hasToolParts = (message: UIMessage) => message.parts.some(isToolPart);

type EligibleTurn = { id: string; position: number };

/**
 * The assistant turns of one session (chronological messages) that belong to a set, oldest
 * first, with their position: the 1-based index of the assistant message among the session's
 * assistant messages. Every set needs a text answer over MIN_ANSWER_CHARS, since cutFixture
 * drops the rest.
 *  - retrieval:  a context-search tool part in the turn
 *  - multi-turn: position 3 to 6, with tool parts in an earlier assistant turn
 *  - late-turn:  position 7 or later
 */
function eligibleTurns(set: FixtureSet, messages: UIMessage[]): EligibleTurn[] {
    const selected: EligibleTurn[] = [];
    let position = 0;
    let earlierTools = false;
    for (const message of messages) {
        if (message.role !== "assistant") continue;
        position += 1;
        const long = hasLongAnswer(message);
        const entry = { id: message.id, position };
        if (set === "retrieval" && long && message.parts.some(isContextSearchPart)) selected.push(entry);
        if (set === "multi-turn" && long && position >= 3 && position <= 6 && earlierTools) selected.push(entry);
        if (set === "late-turn" && long && position >= 7) selected.push(entry);
        if (hasToolParts(message)) earlierTools = true;
    }
    return selected;
}

/** The ids of the eligible assistant turns of a session, oldest first (see eligibleTurns). */
export function selectAssistantTurns(set: FixtureSet, messages: UIMessage[]): string[] {
    return eligibleTurns(set, messages).map((t) => t.id);
}

/**
 * Up to `count` of the eligible turns (ascending positions), spread as evenly as possible and
 * always including the last one, with no two adjacent positions. The last is taken first; then,
 * from the evenly spaced targets downwards, the unchosen turn nearest to each target that is not
 * adjacent to a chosen one (ties go to the later turn). When no such turn is left (a short
 * session) fewer than `count` are returned rather than an adjacent pair.
 */
export function pickSpread<T extends { position: number }>(eligible: readonly T[], count: number): T[] {
    if (count <= 1) return eligible.length > 0 ? [eligible[eligible.length - 1]!] : [];
    const m = eligible.length;
    const chosen: number[] = [];
    for (let k = count - 1; k >= 0 && chosen.length < m; k -= 1) {
        const target = m === 1 ? 0 : Math.round((k * (m - 1)) / (count - 1));
        let best = -1;
        for (let i = 0; i < m; i += 1) {
            if (chosen.includes(i)) continue;
            if (chosen.some((c) => Math.abs(eligible[c]!.position - eligible[i]!.position) === 1)) continue;
            if (best === -1 || Math.abs(i - target) < Math.abs(best - target) || (Math.abs(i - target) === Math.abs(best - target) && i > best)) best = i;
        }
        if (best === -1) break;
        chosen.push(best);
    }
    return chosen.sort((a, b) => a - b).map((i) => eligible[i]!);
}

/**
 * The turns to cut from one session, in the order they are tried. With perSession 1 (the
 * default) these are all eligible turns oldest first and the caller takes the first that cuts,
 * as before. With more, pickSpread chooses the cut points (late-turn only: the other sets keep
 * one fixture per session).
 */
export function selectCutTurns(set: FixtureSet, messages: UIMessage[], perSession = 1): string[] {
    const eligible = eligibleTurns(set, messages);
    if (perSession <= 1 || set !== "late-turn") return eligible.map((t) => t.id);
    return pickSpread(eligible, perSession).map((t) => t.id);
}

/** Fixture ids from a text file, one per line; blank lines are ignored and a repeated id keeps its first place. */
export function parseIdsFile(text: string): string[] {
    const ids: string[] = [];
    for (const raw of text.split(/\r?\n/)) {
        const id = raw.trim();
        if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
}

/**
 * The fixtures a run covers. With `ids` (--ids-file) only those, in the order given; an id that
 * matches no fixture is an error naming the count and the first few ids, before any call.
 * `limit` applies afterwards.
 */
export function selectFixtures(all: Fixture[], ids: string[] | undefined, limit: number | undefined): Fixture[] {
    let picked = all;
    if (ids) {
        const byId = new Map(all.map((f) => [f.id, f]));
        const unknown = ids.filter((id) => !byId.has(id));
        if (unknown.length > 0) throw new Error(`--ids-file has ${unknown.length} id(s) with no fixture, e.g. ${unknown.slice(0, 3).join(", ")}`);
        picked = ids.map((id) => byId.get(id)!);
    }
    return limit ? picked.slice(0, limit) : picked;
}

const toIso = (v: string | Date): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

/** Rows parsed and put in createdAt order (stable for equal times). */
export function parseSessionRows(rows: StoredMessageRow[]): { message: UIMessage; row: StoredMessageRow }[] {
    return rows
        .map((row, index) => ({ row, index, message: cleanStoredContent(row.content), at: new Date(row.createdAt).getTime() }))
        .filter((r): r is typeof r & { message: UIMessage } => r.message !== null)
        .sort((a, b) => a.at - b.at || a.index - b.index)
        .map(({ message, row }) => ({ message, row }));
}

/**
 * Cut one session at an assistant message. The history is everything before that turn's user
 * message, collapsed at the newest compaction checkpoint the way the chat path does it. Returns
 * null when the message is not an assistant message of these rows, has no user message before
 * it, or its text answer is not over MIN_ANSWER_CHARS.
 */
export function cutFixture(rows: StoredMessageRow[], assistantMessageId: string, meta: FixtureMeta): Fixture | null {
    const parsed = parseSessionRows(rows);
    const cutIndex = parsed.findIndex(({ message }) => message.id === assistantMessageId);
    if (cutIndex === -1) return null;
    const { message: answer, row: answerRow } = parsed[cutIndex]!;
    if (answer.role !== "assistant" || !hasLongAnswer(answer)) return null;

    let userIndex = -1;
    for (let i = cutIndex - 1; i >= 0; i--) {
        if (parsed[i]!.message.role === "user") {
            userIndex = i;
            break;
        }
    }
    if (userIndex === -1) return null;
    const { message: userMessage, row: userRow } = parsed[userIndex]!;

    const before = parsed.slice(0, userIndex);
    const history = sliceHistoryAtCheckpoint(before.map((p) => p.message));
    const kept = new Set(history.map((m) => m.id));
    const historyTimes: Record<string, string> = {};
    for (const { message, row } of before) {
        if (!kept.has(message.id) || row.createdAt == null) continue;
        const at = new Date(row.createdAt);
        if (!Number.isNaN(at.getTime())) historyTimes[message.id] = at.toISOString();
    }

    const recalled = (answer.metadata as { recalledMemories?: unknown } | undefined)?.recalledMemories;
    return {
        id: `${meta.instance}:${answerRow.session}:${answer.id}`,
        set: meta.set,
        instance: meta.instance,
        agent: meta.agent,
        model: answerRow.model ?? "",
        askedAt: toIso(userRow.createdAt),
        history,
        ...(Object.keys(historyTimes).length > 0 ? { historyTimes } : {}),
        userMessage,
        turnToolParts: answer.parts.filter(isToolPart),
        recordedAnswer: answerText(answer),
        ...(Array.isArray(recalled) && recalled.length > 0 ? { recalledMemories: recalled } : {}),
        ...(meta.feedback === 0 || meta.feedback === 1 ? { feedback: meta.feedback } : {}),
    };
}

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");

/** `<dir>/<instance>/<set>/<id with unsafe characters replaced>.json`. */
export function fixtureFilePath(dir: string, fixture: Pick<Fixture, "id" | "instance" | "set">): string {
    if (!SAFE_SEGMENT.test(fixture.instance) || fixture.instance === "." || fixture.instance === "..") {
        throw new Error(`Fixture instance name "${fixture.instance}" is not a plain directory name.`);
    }
    if (!FIXTURE_SETS.includes(fixture.set)) throw new Error(`Unknown fixture set "${fixture.set}".`);
    return path.join(dir, fixture.instance, fixture.set, `${safeName(fixture.id)}.json`);
}
