import { randomUUID } from "node:crypto";
import type { UIMessage } from "ai";

/**
 * Persistence for a NON-streamed agent run (`stream: false`).
 *
 * The streaming route saves a turn in its `onFinish`. The synchronous route
 * read a session's history but never wrote to it, so a caller that sent the
 * `session` header got an answer and an empty session: no history to read
 * back, and no memory of the previous call on the next one.
 *
 * A synchronous run hands back only its final answer, so that is what is
 * stored: the caller's message and one assistant text message. With an
 * `outputSchema` the answer is the structured object, stored as its JSON text
 * — the same thing the caller received.
 */

type StoredMessage = UIMessage;

function asUserMessage(message: unknown, newId: () => string): StoredMessage | undefined {
  if (!message || typeof message !== "object") return undefined;
  const candidate = message as { id?: unknown; role?: unknown; parts?: unknown };
  if (candidate.role !== "user") return undefined;
  if (!Array.isArray(candidate.parts) || candidate.parts.length === 0) return undefined;
  const id = typeof candidate.id === "string" && candidate.id.trim() !== "" ? candidate.id : newId();
  return { ...(message as object), id } as StoredMessage;
}

function answerText(answer: unknown): string {
  if (answer == null) return "";
  if (typeof answer === "string") return answer.trim() === "" ? "" : answer;
  try {
    return JSON.stringify(answer) ?? "";
  } catch {
    return "";
  }
}

/** The messages one synchronous turn leaves in its session: the user's, then the answer. */
export function buildSyncTurnMessages(input: {
  message: unknown;
  answer: unknown;
  newId?: () => string;
}): StoredMessage[] {
  const newId = input.newId ?? randomUUID;
  const messages: StoredMessage[] = [];
  const user = asUserMessage(input.message, newId);
  if (user) messages.push(user);
  const text = answerText(input.answer);
  if (text) {
    messages.push({ id: newId(), role: "assistant", parts: [{ type: "text", text }] } as StoredMessage);
  }
  return messages;
}

/**
 * Saves the turn when there is a session and a signed-in caller (the same
 * condition as the streaming route). Returns whether anything was saved.
 * Never throws: the caller already has its answer, and losing the history
 * entry must not turn a successful run into an error.
 */
export async function persistSyncTurn(deps: {
  session?: string | null;
  userId?: number | null;
  message: unknown;
  answer: unknown;
  model?: string;
  save: (args: { session: string; user: number; messages: StoredMessage[]; model?: string }) => Promise<unknown>;
  /** The session that already stores a message with this id, if any. */
  findMessageSession: (messageId: string) => Promise<string | undefined>;
  newId?: () => string;
  log?: (message: string, error: unknown) => void;
}): Promise<boolean> {
  const { session, userId } = deps;
  if (!session || userId == null) return false;
  const newId = deps.newId ?? randomUUID;
  const log = deps.log ?? ((message, error) => console.error(message, error));
  try {
    const messages = buildSyncTurnMessages({ message: deps.message, answer: deps.answer, newId });
    if (messages.length === 0) return false;

    // Messages are upserted on their id. An API client that sends the same
    // id on every call would otherwise pull its earlier message out of the
    // session it belongs to; within one session the same id is a retry and
    // keeps overwriting, as intended.
    const first = messages[0]!;
    if (first.role === "user") {
      const storedIn = await deps.findMessageSession(first.id);
      if (storedIn !== undefined && storedIn !== session) {
        messages[0] = { ...first, id: newId() };
      }
    }

    await deps.save({
      session,
      user: userId,
      messages,
      ...(deps.model ? { model: deps.model } : {}),
    });
    return true;
  } catch (error) {
    log("[EXULU] could not store the synchronous run in session " + session + ".", error);
    return false;
  }
}
