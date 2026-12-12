import type { ArmRequest } from "./arms";
import { citationCheck, citedChunkIds, extractIdentifiers, identifierCheck } from "./checks";

const cite = (chunk: string) => `{item_name: manual.pdf, item_id: i1, context: ctx, chunk_id: ${chunk}, chunk_index: 0}`;
const request = (text: string): ArmRequest => ({ system: "s", messages: [{ role: "user", content: text }] });

test("citedChunkIds reads the inline citation objects", () => {
    expect(citedChunkIds(`A ${cite("c-1")} B ${cite("c-2")} again ${cite("c-1")}`)).toEqual(["c-1", "c-2"]);
    expect(citedChunkIds("no citations, chunk_id alone is not one")).toEqual([]);
});

test("a citation in the baseline whose chunk_id is absent from the candidate request fails", () => {
    const baseline = `Answer ${cite("c-1")} and ${cite("c-2")}`;
    expect(citationCheck(baseline, request("evidence c-1 only"))).toEqual({ ok: false, missing: ["c-2"] });
    expect(citationCheck(baseline, request("evidence c-1 and c-2"))).toEqual({ ok: true, missing: [] });
});

test("a baseline citation that was not in the baseline's own request is ignored", () => {
    const baseline = `Answer ${cite("c-1")} and invented ${cite("c-9")}`;
    const result = citationCheck(baseline, request("only c-1 here"), request("c-1 and c-2 were retrieved"));
    expect(result).toEqual({ ok: true, missing: [] });
    // Without the baseline request the invented one cannot be told apart.
    expect(citationCheck(baseline, request("only c-1 here")).missing).toEqual(["c-9"]);
});

test("identifiers: part numbers, file names and numbers with units from the baseline must appear in the candidate", () => {
    expect(identifierCheck("Use FST-2XT, see Handbuch_A.pdf, 24 V", "Use FST-2XT (Handbuch_A.pdf) at 24 V").ok).toBe(true);
    expect(identifierCheck("Use FST-2XT", "Use the controller").missing).toEqual(["FST-2XT"]);
});

test("identifier comparison ignores separator differences between FST-2XT and FST2XT", () => {
    expect(identifierCheck("Use FST-2XT", "Use FST2XT")).toEqual({ ok: true, missing: [] });
    expect(identifierCheck("Use FST2XT", "Use fst 2xt")).toEqual({ ok: true, missing: [] });
});

describe("extractIdentifiers", () => {
    test("finds codes of at least 4 characters mixing letters and digits", () => {
        expect(extractIdentifiers("Part FST-2XT and EN81-20, also A1 and B22")).toEqual(["FST-2XT", "EN81-20"]);
    });
    test("ignores plain words, plain numbers and dates", () => {
        expect(extractIdentifiers("The controller was installed on 2026-12-12 with 1234 steps")).toEqual([]);
    });
    test("finds file names with a known extension", () => {
        expect(extractIdentifiers("see Handbuch_A.pdf and plan-v2.final.xlsx")).toContain("Handbuch_A.pdf");
        expect(extractIdentifiers("see Handbuch_A.pdf and plan-v2.final.xlsx")).toContain("plan-v2.final.xlsx");
    });
    test("finds numbers followed by a unit, with a space or without, and decimals", () => {
        expect(extractIdentifiers("24 V, 2,5 mm, 10kg and 5 apples")).toEqual(["24 V", "2,5 mm", "10kg"]);
    });
    test("deduplicates", () => {
        expect(extractIdentifiers("FST-2XT then FST-2XT")).toEqual(["FST-2XT"]);
    });
});

test("chunk ids match as whole tokens: c-1 is not found inside c-10", () => {
    const baseline = `Answer ${cite("c-1")}`;
    expect(citationCheck(baseline, request("evidence c-10 only")).missing).toEqual(["c-1"]);
    expect(citationCheck(baseline, request("line one\nc-1\nline")).ok).toBe(true);
    expect(citationCheck(baseline, request('{"chunk_id":"c-1"}')).ok).toBe(true);
});

test("citation objects are not identifiers: stripped from both texts before the comparison", () => {
    const baseline = `See ${cite("abc-123x")} for FST-2XT`;
    expect(extractIdentifiers(baseline)).toEqual(["FST-2XT"]);
    expect(identifierCheck(baseline, "FST-2XT is used").ok).toBe(true);
});
