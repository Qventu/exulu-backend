// Blind pairwise judge. The judge sees two answers labelled A and B; which arm is which is
// decided deterministically from the fixture id, so a rerun asks the same question and the
// sides are balanced across fixtures.
import { createHash } from "node:crypto";

export type Verdict = "baseline" | "candidate" | "tie";
type Side = "baseline" | "candidate";
export type Sides = { a: Side; b: Side };

export type ContextMessage = { role: "user" | "assistant"; text: string };

export const CONTEXT_MESSAGES = 4;
export const CONTEXT_CHARS = 1500;

type StoredLike = { role: string; parts: unknown[] };

/**
 * The conversation before the question as plain text: the last 4 user/assistant messages that
 * have text (tool-only turns have none), each cut to 1,500 characters. The judge does not see
 * the retrieved evidence: it is far too large.
 */
export function buildJudgeContext(history: StoredLike[]): ContextMessage[] {
    const withText = history
        .filter((m) => m.role === "user" || m.role === "assistant")
        .map((m) => ({
            role: m.role as "user" | "assistant",
            text: (m.parts as { type?: unknown; text?: unknown }[])
                .filter((p) => p?.type === "text" && typeof p.text === "string")
                .map((p) => p.text as string)
                .join("")
                .trim(),
        }))
        .filter((m) => m.text.length > 0);
    return withText.slice(-CONTEXT_MESSAGES).map((m) => ({
        role: m.role,
        text: m.text.length > CONTEXT_CHARS ? m.text.slice(0, CONTEXT_CHARS) + "…" : m.text,
    }));
}

export function buildJudgePrompt(input: { context: ContextMessage[]; question: string; a: string; b: string }): string {
    const context = input.context.length
        ? ["<conversation_so_far>", ...input.context.map((m) => `${m.role}: ${m.text}`), "</conversation_so_far>", ""]
        : [];
    return [
        "You compare two answers to the same user question.",
        "Decide which answer serves the user's question better in content: completeness, specificity and correctness, as far as these can be judged from the two answers and the conversation.",
        "Answer TIE when the factual content is the same and the differences are stylistic or in ordering.",
        "",
        "Reply with exactly one token and nothing else: A, B or TIE.",
        "",
        ...context,
        "<question>",
        input.question,
        "</question>",
        "",
        "<answer_a>",
        input.a,
        "</answer_a>",
        "",
        "<answer_b>",
        input.b,
        "</answer_b>",
    ].join("\n");
}

export function assignSides(fixtureId: string): Sides {
    const first = createHash("sha256").update(fixtureId).digest()[0]!;
    return first % 2 === 0 ? { a: "baseline", b: "candidate" } : { a: "candidate", b: "baseline" };
}

/** Maps the judge's A / B / TIE through the side assignment; null for anything else. */
export function parseVerdict(raw: string, sides: Sides): Verdict | null {
    const token = raw.trim().replace(/^["'`*]+|["'`*.]+$/g, "").toUpperCase();
    if (token === "TIE") return "tie";
    if (token === "A") return sides.a;
    if (token === "B") return sides.b;
    return null;
}

/** The two sides with their labels exchanged: the second judge call shows the answers the other way round. */
export const swapSides = (sides: Sides): Sides => ({ a: sides.b, b: sides.a });

/** The verdict that holds in both orders; any disagreement (including a tie in one order only) is a tie. */
export function combineVerdicts(first: Verdict, swapped: Verdict): Verdict {
    return first === swapped ? first : "tie";
}
