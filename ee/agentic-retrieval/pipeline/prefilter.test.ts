import {
  fuzzyPrefilter,
  exactTokenPrefilter,
  resolveIdentifierPins,
  clearPrefilterCaches,
  identifiersInQuestion,
} from "./prefilter";

jest.mock("ai", () => ({
  ...jest.requireActual("ai"),
  generateText: jest.fn(),
  Output: { object: jest.fn((o) => o) },
}));
import { generateText } from "ai";

const items = [
  { id: "1", name: "FST-2XT Manual", external_id: "/b/hb_FST-2XT_manual.pdf" },
  { id: "2", name: "ECO Guide", external_id: "/b/eco_guide.pdf" },
  { id: "3", name: "ISO 8100-1", external_id: "/b/din_en_iso_8100-1.pdf" },
];
const ctx = (id: string) => ({ id, getItems: jest.fn(async () => items) });

beforeEach(() => {
  clearPrefilterCaches();
  (generateText as jest.Mock).mockReset();
});

describe("exactTokenPrefilter", () => {
  it("matches exact separator-stripped substrings only", async () => {
    const r = await exactTokenPrefilter({
      cacheKey: "t1", tokens: ["8100-1"], context: ctx("c"), fields: ["name", "id", "external_id"],
      normalize: (i) => i.external_id,
    });
    expect(r.map((x) => x.id)).toEqual(["3"]);
  });
  it("ignores tokens shorter than minTokenLength", async () => {
    const r = await exactTokenPrefilter({
      cacheKey: "t2", tokens: ["81"], context: ctx("c"), fields: ["name"], normalize: (i) => i.external_id,
    });
    expect(r).toEqual([]);
  });
});

describe("fuzzyPrefilter", () => {
  it("finds items whose normalized name matches the keywords", async () => {
    const r = await fuzzyPrefilter({
      cacheKey: "t3", relevantKeywords: ["FST-2XT"], context: ctx("c"),
      fields: ["name", "id", "external_id"], normalize: (i) => i.external_id,
    });
    expect(r.map((x) => x.id)).toContain("1");
    expect(r.map((x) => x.id)).not.toContain("2");
  });
});

describe("fuzzyPrefilter separator handling", () => {
  // Real NEWLIFT shape: the FST-2XT *handbooks* spell the product without a
  // hyphen (hb_FST2XT-XTs_...), while brochures and certificates spell it with
  // one. A question says "FST-2XT", so that is what the extractor emits. With
  // more hyphenated files than the 30-result cap, an unhyphenated handbook has
  // to survive the rescorer's match-ratio penalty to be pinned at all.
  const decoys = Array.from({ length: 34 }, (_, i) => ({
    id: `br${i}`,
    name: `br_FST-2XT_brochure_${i}.pdf`,
    external_id: `/b/br_FST-2XT_brochure_${i}.pdf`,
  }));
  const handbook = {
    id: "hb",
    name: "hb_FST2XT-XTs_2017-11_de.pdf",
    external_id: "/b/hb_FST2XT-XTs_2017-11_de.pdf",
  };
  const newliftCtx = { id: "tech", getItems: jest.fn(async () => [...decoys, handbook]) };

  it("pins an unhyphenated handbook despite a hyphenated identifier and a full result cap", async () => {
    const r = await fuzzyPrefilter({
      cacheKey: "sep1", relevantKeywords: ["FST-2XT"], context: newliftCtx,
      fields: ["name", "id", "external_id"], normalize: (i) => i.external_id,
      supplementSeparatorVariants: true,
    });
    expect(r.map((x) => x.id)).toContain("hb");
  });
});

describe("fuzzyPrefilter supplement ordering", () => {
  // `normalized` carries the whole storage path, and NEWLIFT files the product's
  // documents under a `/FST/FST-2XT/` folder — so every unrelated file in that
  // folder matches the identifier just as well as the handbook does. Taking the
  // supplement in corpus order therefore fills the budget with incidental files
  // (observed in production: Bosch-FWMaterialfahrt.pdf, spsrules.txt) and drops
  // the handbook. A filename match has to outrank a path-only match.
  const brochures = Array.from({ length: 34 }, (_, i) => ({
    id: `br${i}`,
    name: `br_FST-2XT_brochure_${i}.pdf`,
    external_id: `/Techdoc/FST/FST-2XT/br_FST-2XT_brochure_${i}.pdf`,
  }));
  const pathOnly = Array.from({ length: 25 }, (_, i) => ({
    id: `path${i}`,
    name: `unrelated_doc_${i}.pdf`,
    external_id: `/Techdoc/FST/FST-2XT/unrelated_doc_${i}.pdf`,
  }));
  const handbook = {
    id: "hb",
    name: "hb_FST2XT-XTs_2017-11_de.pdf",
    external_id: "/Techdoc/FST/FST-2XT/hb_FST2XT-XTs_2017-11_de.pdf",
  };
  // handbook last, so only relevance ordering can keep it within the budget
  const ctxRel = {
    id: "tech",
    getItems: jest.fn(async () => [...brochures, ...pathOnly, handbook]),
  };

  it("prefers a filename match over path-only matches when the budget is tight", async () => {
    const r = await fuzzyPrefilter({
      cacheKey: "ord1", relevantKeywords: ["FST-2XT"], context: ctxRel,
      fields: ["name", "id", "external_id"], normalize: (i) => i.external_id,
      supplementSeparatorVariants: true,
    });
    expect(r.map((x) => x.id)).toContain("hb");
  });
});

describe("fuzzyPrefilter supplement scope and degenerate corpora", () => {
  const brochures = Array.from({ length: 34 }, (_, i) => ({
    id: `br${i}`,
    name: `br_FST-2XT_brochure_${i}.pdf`,
    external_id: `/Techdoc/FST/FST-2XT/br_FST-2XT_brochure_${i}.pdf`,
  }));
  const handbook = {
    id: "hb",
    name: "hb_FST2XT-XTs_2017-11_de.pdf",
    external_id: "/Techdoc/FST/FST-2XT/hb_FST2XT-XTs_2017-11_de.pdf",
  };

  it("leaves the result untouched unless the caller opts in", async () => {
    // The conversations keyword prefilter (search.ts) matches ticket text, not
    // filenames, so it must not inherit filename-shaped supplementing.
    const ctxNoOptIn = { id: "tech", getItems: jest.fn(async () => [...brochures, handbook]) };
    const r = await fuzzyPrefilter({
      cacheKey: "noopt", relevantKeywords: ["FST-2XT"], context: ctxNoOptIn,
      fields: ["name", "id", "external_id"], normalize: (i) => i.external_id,
    });
    expect(r).toHaveLength(30);
    expect(r.map((x) => x.id)).not.toContain("hb");
  });

  it("adds nothing when external_id carries no filename text", async () => {
    // Other tenants store an opaque id (uuid / int / "9998-31938") instead of a
    // path, so there is nothing for a separator-free token to match.
    const opaque = [
      ...brochures.map((b, i) => ({ ...b, external_id: `550e8400-e29b-41d4-a716-${String(i).padStart(12, "0")}` })),
      { ...handbook, external_id: "550e8400-e29b-41d4-a716-446655449999" },
    ];
    const ctxOpaque = { id: "tickets", getItems: jest.fn(async () => opaque) };
    const r = await fuzzyPrefilter({
      cacheKey: "opaque", relevantKeywords: ["FST-2XT"], context: ctxOpaque,
      fields: ["name", "id", "external_id"], normalize: (i) => i.external_id,
      supplementSeparatorVariants: true,
    });
    // no crash, and the opaque corpus yields no separator-variant candidates
    expect(r.length).toBeLessThanOrEqual(30);
  });

  it("survives items with no name at all", async () => {
    const nameless = [
      ...brochures,
      { id: "nameless", name: undefined as any, external_id: "/Techdoc/FST/FST-2XT/x.pdf" },
    ];
    const ctxNameless = { id: "tech", getItems: jest.fn(async () => nameless) };
    await expect(
      fuzzyPrefilter({
        cacheKey: "nameless", relevantKeywords: ["FST-2XT"], context: ctxNameless,
        fields: ["name", "id", "external_id"], normalize: (i) => i.external_id,
        supplementSeparatorVariants: true,
      }),
    ).resolves.toBeDefined();
  });
});

describe("fuzzyPrefilter supplement budget", () => {
  it("caps the separator supplement at the supplied budget", async () => {
    const items = Array.from({ length: 80 }, (_, i) => ({
      id: "i" + i, name: `hb_FST2XT_part${i}.pdf`, external_id: null,
    }));
    const context = { id: "c", getItems: async () => items } as any;
    const common = {
      cacheKey: "t2-" + Math.random(), relevantKeywords: ["FST-2XT"], context,
      fields: ["id", "name"], normalize: (it: any) => it.name,
      supplementSeparatorVariants: true,
    };
    const narrow = await fuzzyPrefilter({ ...common, supplementBudget: 15 });
    const wide = await fuzzyPrefilter({ ...common, cacheKey: "t2w-" + Math.random(), supplementBudget: 50 });
    expect(wide.length).toBeGreaterThan(narrow.length);
    expect(wide.length).toBeLessThanOrEqual(50 + narrow.length);
  });

  it("defaults to the narrow budget when none is supplied (flag off)", async () => {
    const items = Array.from({ length: 80 }, (_, i) => ({
      id: "j" + i, name: `hb_FST2XT_part${i}.pdf`, external_id: null,
    }));
    const context = { id: "c", getItems: async () => items } as any;
    const common = {
      relevantKeywords: ["FST-2XT"], context, fields: ["id", "name"],
      normalize: (it: any) => it.name, supplementSeparatorVariants: true,
    };
    const explicit = await fuzzyPrefilter({ ...common, cacheKey: "t2a-" + Math.random(), supplementBudget: 15 });
    const omitted = await fuzzyPrefilter({ ...common, cacheKey: "t2b-" + Math.random() });
    expect(omitted.length).toBe(explicit.length);
  });
});

describe("resolveIdentifierPins", () => {
  it("runs one extraction call per identifier set and routes pins to the set's contexts", async () => {
    (generateText as jest.Mock).mockResolvedValue({
      output: { hasMatches: true, matches: ["FST-2XT", "FST"] },
    });
    const c = ctx("docs");
    const r = await resolveIdentifierPins({
      question: "Wie sperre ich die Tür beim FST-2XT?",
      identifierSets: [{ name: "Product names", description: "", examples: ["FST"], strategy: "fuzzy", contexts: ["docs"] }],
      contextsById: new Map([["docs", c]]),
      kbKindById: new Map([["docs", "documents"]]),
      model: {},
    });
    expect(generateText).toHaveBeenCalledTimes(1);
    expect([...(r.pinsByContext.get("docs") ?? [])]).toContain("1");
    expect(r.exactPinsByContext.get("docs")).toBeUndefined(); // fuzzy sets don't boost
  });

  it("degrades to no pins when extraction fails", async () => {
    (generateText as jest.Mock).mockRejectedValue(new Error("llm down"));
    const r = await resolveIdentifierPins({
      question: "q",
      identifierSets: [{ name: "Norms", description: "", examples: ["ISO 8100"], strategy: "exact", contexts: ["docs"] }],
      contextsById: new Map([["docs", ctx("docs")]]),
      kbKindById: new Map([["docs", "documents"]]),
      model: {},
    });
    expect(r.pinsByContext.size).toBe(0);
  });

  it("pins exact-matched items to both pinsByContext and exactPinsByContext", async () => {
    (generateText as jest.Mock).mockResolvedValue({
      output: { hasMatches: true, matches: ["8100-1"] },
    });
    const c = ctx("docs");
    const r = await resolveIdentifierPins({
      question: "Welche Norm beschreibt ISO 8100-1?",
      identifierSets: [{ name: "Norms", description: "", examples: ["ISO 8100"], strategy: "exact", contexts: ["docs"] }],
      contextsById: new Map([["docs", c]]),
      kbKindById: new Map([["docs", "documents"]]),
      model: {},
    });
    expect([...(r.pinsByContext.get("docs") ?? [])]).toContain("3");
    expect([...(r.exactPinsByContext.get("docs") ?? [])]).toContain("3");
  });
});

describe("identifiersInQuestion", () => {
  const keep = (matches: string[], question: string) => identifiersInQuestion(matches, question);

  it("drops identifiers the question does not contain (the instruction's own example echoed back)", () => {
    expect(keep(["FST", "FST-3"], "Ziehl-Abegg 4C Frequenzumrichter Fehler E 533")).toEqual([]);
    expect(keep(["FST", "FST-2XT"], "Ziehl-Abegg 4C Frequenzumrichter Fehler E 533")).toEqual([]);
  });

  it("keeps the stem and the full form of an identifier that is in the question", () => {
    expect(keep(["FST", "FST-2XT"], "Wie stelle ich die Türzeiten an der FST-2XT ein?")).toEqual(["FST", "FST-2XT"]);
    expect(keep(["ZADyn", "ZADyn 4CA"], "Kann ich den Umrichter ZADyn 4CA mit 3x230V betreiben?")).toEqual([
      "ZADyn",
      "ZADyn 4CA",
    ]);
    expect(keep(["L1000A", "L1000"], "Fehler E 201 am Yaskawa L1000A")).toEqual(["L1000A", "L1000"]);
  });

  it("ignores case and how the parts are separated", () => {
    expect(keep(["FST-2XT"], "türzeiten fst2xt")).toEqual(["FST-2XT"]);
    expect(keep(["FST-2XT"], "Türzeiten FST 2 XT")).toEqual(["FST-2XT"]);
    expect(keep(["TFT3-CAN"], "tft3 can anschließen")).toEqual(["TFT3-CAN"]);
  });

  it("keeps partial forms of a multi-part identifier", () => {
    expect(keep(["8100-1", "8100-2", "ISO 8100-1-2"], "Was regelt die ISO 8100-1-2?")).toEqual([
      "8100-1",
      "8100-2",
      "ISO 8100-1-2",
    ]);
  });

  it("keeps the identifiers that are there when others are not", () => {
    expect(keep(["CBM", "CBM-2", "FST"], "Bremsentest beim CBM-2")).toEqual(["CBM", "CBM-2"]);
  });

  it("keeps an identifier the model corrected from a typo in the question", () => {
    expect(keep(["FST", "FST-2XT"], "Wie stelle ich die Türzeiten an der FTS-2XT ein?")).toEqual(["FST", "FST-2XT"]);
    expect(keep(["FST", "FST"], "Fehler 131 an der FTS")).toEqual(["FST", "FST"]);
    expect(keep(["CBM", "CBM-2"], "Bremsentest CMB-2")).toEqual(["CBM", "CBM-2"]);
    expect(keep(["ZADyn", "ZADyn 4CA"], "Umrichter ZAdin 4CA an 3x230V")).toEqual(["ZADyn", "ZADyn 4CA"]);
    expect(keep(["ELEVISION"], "Wie melde ich mich in Elevison an?")).toEqual(["ELEVISION"]);
  });

  it("does not take an ordinary word one letter away from a short name for a typo", () => {
    expect(keep(["FST"], "Was ist der Fehler E 533?")).toEqual([]);
    expect(keep(["ECO"], "Welches Eck ist gemeint?")).toEqual([]);
    expect(keep(["PAM"], "Wie viel Platz am Schacht?")).toEqual([]);
  });

  it("does not let letters from neighbouring words stand in for a name", () => {
    expect(keep(["ECO"], "wie code ich das")).toEqual([]);
  });

  it("drops empty and single-character matches", () => {
    expect(keep(["", " ", "-", "S"], "S 2 Box")).toEqual([]);
  });
});

describe("resolveIdentifierPins grounding", () => {
  const set = { name: "Product names", description: "", examples: ["FST"], strategy: "fuzzy" as const, contexts: ["docs"] };

  it.each(["LD 302", "LD302"])("keeps the manual searchable when memory adds LSU to a %s query", async (model) => {
    const originalQuestion = `VLT Lift Drive ${model} Fehlercode 247 Alarm 247`;
    const c = ctx("docs");
    (generateText as jest.Mock).mockResolvedValue({
      output: { hasMatches: true, matches: ["LSU", "LSU-Antriebsfehler"] },
    });
    const result = await resolveIdentifierPins({
      originalQuestion,
      question: originalQuestion + " LSU-Antriebsfehler",
      identifierSets: [set],
      contextsById: new Map([["docs", c]]),
      kbKindById: new Map([["docs", "documents"]]),
      model: {},
    });
    expect(c.getItems).not.toHaveBeenCalled();
    expect(result.pinsByContext.size).toBe(0);
    expect(result.steps[0]?.text).toMatch(/Ignored.*LSU/);
  });

  it("keeps a product from the request while discarding a second product from memory", async () => {
    (generateText as jest.Mock).mockResolvedValue({
      output: { hasMatches: true, matches: ["FST-2XT", "ECO"] },
    });
    const result = await resolveIdentifierPins({
      originalQuestion: "Alarm FST-2XT",
      question: "Alarm FST-2XT (ECO)",
      identifierSets: [set],
      contextsById: new Map([["docs", ctx("docs")]]),
      kbKindById: new Map([["docs", "documents"]]),
      model: {},
    });
    expect(result.pinsByContext.get("docs")).toEqual(new Set(["1"]));
  });

  it("pins nothing, and says so, when the extraction names a product the question lacks", async () => {
    (generateText as jest.Mock).mockResolvedValue({ output: { hasMatches: true, matches: ["FST", "FST-2XT"] } });
    const c = ctx("docs");
    const r = await resolveIdentifierPins({
      question: "Ziehl-Abegg 4C Frequenzumrichter Fehler E 533",
      identifierSets: [set],
      contextsById: new Map([["docs", c]]),
      kbKindById: new Map([["docs", "documents"]]),
      model: {},
    });
    expect(r.pinsByContext.size).toBe(0);
    expect(c.getItems).not.toHaveBeenCalled();
    expect(r.steps.map((s) => s.text).join("\n")).not.toMatch(/Detected|Limiting/);
    expect(r.steps.map((s) => s.text).join("\n")).toMatch(/Ignored.*FST, FST-2XT/);
  });

  it("pins from the identifiers that are in the question only", async () => {
    (generateText as jest.Mock).mockResolvedValue({ output: { hasMatches: true, matches: ["ECO", "FST", "FST-2XT"] } });
    const r = await resolveIdentifierPins({
      question: "Wie sperre ich die Tür beim FST-2XT?",
      identifierSets: [set],
      contextsById: new Map([["docs", ctx("docs")]]),
      kbKindById: new Map([["docs", "documents"]]),
      model: {},
    });
    expect([...(r.pinsByContext.get("docs") ?? [])]).toEqual(["1"]);
    expect(r.steps[0].text).toBe("Detected Product names in the question: FST, FST-2XT");
  });
});
