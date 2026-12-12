// Blind pairwise judge. The judge sees two answers labelled A and B; which arm is which is
// decided deterministically from the fixture id, so a rerun asks the same question and the
// sides are balanced across fixtures.
import { createHash } from "node:crypto";

export type Verdict = "baseline" | "candidate" | "tie";
type Side = "baseline" | "candidate";
export type Sides = { a: Side; b: Side };

export function buildJudgePrompt(input: { question: string; a: string; b: string }): string {
    return [
        "You compare two answers to the same user question. Both answers were written from the same evidence.",
        "Decide which answer serves the user's question better: correct, complete, grounded in the evidence, clear.",
        "Answer TIE when the differences are stylistic only (wording, formatting, order, length).",
        "",
        "Reply with exactly one token and nothing else: A, B or TIE.",
        "",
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
