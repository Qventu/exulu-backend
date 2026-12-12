// Deterministic checks between the baseline answer and the candidate. They report what is
// missing for a human to read; false positives are acceptable, silent passes are not.
import type { ArmRequest } from "./arms";

const CITATION = /\{[^{}]*?\bchunk_id:\s*([^,}\s]+)[^{}]*\}/g;

/** The chunk ids of the inline `{item_name: …, chunk_id: …}` citations in an answer. */
export function citedChunkIds(answer: string): string[] {
    return [...new Set([...answer.matchAll(CITATION)].map((m) => m[1]!))];
}

/** Every string inside the request's messages, one per line, so ids are found as written. */
function requestText(request: ArmRequest): string {
    const out: string[] = [];
    const walk = (v: unknown) => {
        if (typeof v === "string") out.push(v);
        else if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(request.messages);
    return out.join("\n");
}

/** `id` occurs as a whole token: not glued to more id characters, so "c-1" is not in "c-10". */
function hasToken(text: string, id: string): boolean {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(text);
}

/** The text without its inline citation objects (their ids are not identifiers of the answer). */
export const stripCitations = (text: string): string => text.replace(/\{[^{}]*?\bchunk_id:[^{}]*\}/g, " ");

/**
 * Passes when every chunk the baseline answer cites occurs in the candidate request's messages.
 * With `baselineRequest`, a citation whose chunk is not in the baseline's own request either is
 * ignored: the model invented it, the candidate cannot be blamed.
 */
export function citationCheck(baseline: string, candidate: ArmRequest, baselineRequest?: ArmRequest): { ok: boolean; missing: string[] } {
    const candidateText = requestText(candidate);
    const baselineText = baselineRequest ? requestText(baselineRequest) : undefined;
    const missing = citedChunkIds(baseline).filter(
        (id) => (baselineText === undefined || hasToken(baselineText, id)) && !hasToken(candidateText, id),
    );
    return { ok: missing.length === 0, missing };
}

const FILE_EXTENSIONS =
    "pdf|docx?|xlsx?|pptx?|csv|txt|md|json|xml|html?|png|jpe?g|gif|svg|zip|dwg|dxf|step|stp";
const UNITS = "mm²|cm²|m²|kV|mV|V|mA|A|kW|W|kHz|MHz|Hz|km|cm|mm|m|kg|g|kN|Nm|N|bar|°C|%|ms|min|h|s|l|ml";

/**
 * Identifier extraction, in one place. An identifier is
 *  1. a file name with a known extension (`Handbuch_A.pdf`),
 *  2. a number followed by a unit (`24 V`, `2,5 mm`),
 *  3. a code: letters and digits mixed, optional `- _ . /` separators, at least 4 characters
 *     (`FST-2XT`, `EN81-20`). Dates and plain numbers have no letters and are not codes.
 * Returned as written, deduplicated, in order of first appearance.
 */
export function extractIdentifiers(raw: string): string[] {
    const text = stripCitations(raw);
    const found: string[] = [];
    const add = (s: string) => {
        if (!found.includes(s)) found.push(s);
    };
    const fileRe = new RegExp(`[\\p{L}\\p{N}][\\p{L}\\p{N}_.\\-]*\\.(?:${FILE_EXTENSIONS})(?![\\p{L}\\p{N}])`, "giu");
    const unitRe = new RegExp(`(?<![\\p{L}\\p{N}])\\d+(?:[.,]\\d+)?\\s?(?:${UNITS})(?![\\p{L}\\p{N}])`, "gu");
    const codeRe = /[A-Za-z0-9]+(?:[-_./][A-Za-z0-9]+)*/g;
    for (const m of text.matchAll(fileRe)) add(m[0]);
    for (const m of text.matchAll(unitRe)) add(m[0]);
    for (const m of text.matchAll(codeRe)) {
        const token = m[0];
        if (token.length >= 4 && /[A-Za-z]/.test(token) && /\d/.test(token)) add(token);
    }
    return found;
}

/** Lowercased, with whitespace and `- _ . / ,` removed, so `FST-2XT` equals `FST2XT`. */
const normalize = (s: string): string => s.toLowerCase().replace(/[\s\-_./,]+/g, "");

/**
 * Passes when every identifier of `baseline` occurs in `candidateAnswer`. The replay runs it in
 * both directions and counts losses per side: it is not a zero-tolerance gate.
 */
export function identifierCheck(baseline: string, candidateAnswer: string): { ok: boolean; missing: string[] } {
    const haystack = normalize(stripCitations(candidateAnswer));
    const missing = extractIdentifiers(baseline).filter((id) => !haystack.includes(normalize(id)));
    return { ok: missing.length === 0, missing };
}
