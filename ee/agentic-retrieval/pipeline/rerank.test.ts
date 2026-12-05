import { splitChunksIntoGroups, rerankResults } from "./rerank";

const chunk = (id: string, itemId: string, index: number, extra: any = {}) => ({
  chunk_id: id, item_id: itemId, item_name: "item " + itemId, chunk_index: index,
  chunk_content: "c" + id, chunk_hybrid_score: 1, ...extra,
}) as any;
const state = (over: Partial<any> = {}) => ({
  pinnedItemIds: new Set<string>(), userPinnedItemIds: new Set<string>(),
  userRequestedPage: null, keywords: [], importantKeyword: "", ...over,
});
const tuning = { topK: 5, pinBoost: 0.15, identifierBoost: 0.15, pageWindow: 1 };

describe("splitChunksIntoGroups", () => {
  it("returns empty for empty input", () => {
    expect(splitChunksIntoGroups([])).toEqual([]);
  });

  it("splits at index gaps and at 10 chunks", () => {
    const run = Array.from({ length: 12 }, (_, i) => chunk("a" + i, "A", i + 1));
    expect(splitChunksIntoGroups(run).map((g) => g.length)).toEqual([10, 2]);
    const gap = [chunk("b1", "B", 1), chunk("b2", "B", 5)];
    expect(splitChunksIntoGroups(gap)).toHaveLength(2);
  });

  it("groups consecutive chunks together", () => {
    const chunks = [chunk("x1", "X", 0), chunk("x2", "X", 1), chunk("x3", "X", 2)];
    const groups = splitChunksIntoGroups(chunks);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveLength(3);
  });
});

describe("rerankResults", () => {
  it("reranks, applies pin boost, limits to topK, reports genuine max before boosts", async () => {
    const chunks = Array.from({ length: 8 }, (_, i) => chunk("c" + i, "I" + i, 1));
    const reranker = { model: "m", rerank: jest.fn(async (_q: string, items: any[]) =>
      items.map((it, i) => ({ ...it, rerank_score: 0.8 - i * 0.05 }))) } as any;
    const r = await rerankResults({ chunks, query: "q", state: state({ pinnedItemIds: new Set(["I7"]) }), reranker, tuning });
    expect(r.rerank_score_max_genuine).toBeCloseTo(0.8);
    expect(r.limited_results.some((c: any) => c.item_id === "I7")).toBe(true);
    expect(r.limited_results.length).toBe(6);
    const pinned = r.sorted_reranked_results.find((c: any) => c.item_id === "I7");
    expect(pinned!.rerank_score).toBeCloseTo(0.8 - 7 * 0.05 + 0.15);
  });

  it("caps force-included pinned groups at topK (token-bomb regression)", async () => {
    // 30 pinned items — an unbounded force-include would return 30+ groups.
    const chunks = Array.from({ length: 30 }, (_, i) => chunk("c" + i, "P" + i, 1));
    const reranker = { model: "m", rerank: jest.fn(async (_q: string, items: any[]) =>
      items.map((it, i) => ({ ...it, rerank_score: 0.9 - i * 0.01 }))) } as any;
    const r = await rerankResults({
      chunks, query: "q",
      state: state({ pinnedItemIds: new Set(Array.from({ length: 30 }, (_, i) => "P" + i)) }),
      reranker, tuning,
    });
    expect(r.limited_results.length).toBeLessThanOrEqual(2 * tuning.topK);
    // The best-scoring pinned groups survive the cap
    expect(r.limited_results.some((c: any) => c.item_id === "P0")).toBe(true);
  });

  it("preserves the source-KB context tag through chunk grouping", async () => {
    const chunks = [
      { ...chunk("c1", "A", 1), context: { id: "docs", name: "Tech Doc" } },
      { ...chunk("c2", "A", 2), context: { id: "docs", name: "Tech Doc" } },
    ];
    const reranker = { model: "m", rerank: jest.fn(async (_q: string, items: any[]) =>
      items.map((it) => ({ ...it, rerank_score: 0.5 }))) } as any;
    const r = await rerankResults({ chunks, query: "q", state: state(), reranker, tuning });
    expect((r.limited_results[0] as any).context).toEqual({ id: "docs", name: "Tech Doc" });
  });

  it("boosts items whose name matches an identifier token", async () => {
    const chunks = [chunk("c1", "A", 1), chunk("c2", "B", 1)];
    chunks[1].item_name = "hb_FST-2XT_manual";
    const reranker = { model: "m", rerank: jest.fn(async (_q: string, items: any[]) =>
      items.map((it) => ({ ...it, rerank_score: 0.5 }))) } as any;
    const r = await rerankResults({ chunks, query: "q", state: state({ importantKeyword: "FST-2XT" }), reranker, tuning });
    expect(r.sorted_reranked_results[0].item_name).toBe("hb_FST-2XT_manual");
  });

  it("filters to the requested page window when a page was asked for", async () => {
    const chunks = [
      chunk("c1", "A", 1, { chunk_metadata: { page: 12 } }),
      chunk("c2", "A", 2, { chunk_metadata: { page: 40 } }),
    ];
    const reranker = { model: "m", rerank: jest.fn(async (_q: string, items: any[]) =>
      items.map((it) => ({ ...it, rerank_score: 0.5 }))) } as any;
    const r = await rerankResults({ chunks, query: "q", state: state({ userRequestedPage: 12 }), reranker, tuning });
    expect(r.limited_results).toHaveLength(1);
    expect((r.limited_results[0] as any).chunk_metadata.page).toBe(12);
  });

  it("without a reranker falls back to hybrid-score ordering with genuine max 0", async () => {
    const chunks = [chunk("c1", "A", 1, { chunk_hybrid_score: 0.2 }), chunk("c2", "B", 1, { chunk_hybrid_score: 0.9 })];
    const r = await rerankResults({ chunks, query: "q", state: state(), reranker: undefined, tuning });
    expect(r.sorted_reranked_results[0].chunk_id).toBe("c2");
    expect(r.rerank_score_max_genuine).toBe(0);
  });

  it("treats an empty rerank response for non-empty input as the fallback ordering", async () => {
    const chunks = [chunk("c1", "A", 1)];
    const reranker = { model: "m", rerank: jest.fn(async () => []) } as any;
    const r = await rerankResults({ chunks, query: "q", state: state(), reranker, tuning });
    expect(r.sorted_reranked_results).toHaveLength(1);
    expect(r.rerank_score_max_genuine).toBe(0);
    expect((r.sorted_reranked_results[0] as any).rerank_score).toBeUndefined();
  });

  it("returns empty result for empty chunk input", async () => {
    const r = await rerankResults({ chunks: [], query: "q", state: state(), reranker: undefined, tuning });
    expect(r.limited_results).toHaveLength(0);
    expect(r.sorted_reranked_results).toHaveLength(0);
    expect(r.rerank_score_max_genuine).toBe(0);
  });

  it("merges consecutive chunks from the same item before reranking", async () => {
    const chunks = [
      chunk("c1", "A", 0, { chunk_content: "hello" }),
      chunk("c2", "A", 1, { chunk_content: "world" }),
    ];
    const reranker = { model: "m", rerank: jest.fn(async (_q: string, items: any[]) =>
      items.map((it) => ({ ...it, rerank_score: 0.5 }))) } as any;
    await rerankResults({ chunks, query: "q", state: state(), reranker, tuning });
    const passedItems: any[] = reranker.rerank.mock.calls[0][1];
    expect(passedItems).toHaveLength(1);
    expect(passedItems[0].chunk_content).toBe("hello\nworld");
  });
});

describe("duplicate suppression", () => {
  const reranker = { model: "m", rerank: jest.fn(async (_q: string, items: any[]) =>
    items.map((it, i) => ({ ...it, rerank_score: 0.9 - i * 0.01 }))) } as any;

  it("keeps the best-scoring copy and backfills the freed slot", async () => {
    const chunks = Array.from({ length: 6 }, (_, i) => chunk("c" + i, "I" + i, 1));
    const r = await rerankResults({
      chunks, query: "q", state: state(), reranker, tuning: { ...tuning, topK: 3 },
      findNearDuplicates: async () => [["c0", "c1"]],
    });
    const ids = r.limited_results.map((c: any) => c.chunk_id);
    expect(ids).toHaveLength(3);
    expect(ids).toContain("c0");      // better score survives
    expect(ids).not.toContain("c1");  // its near-duplicate is dropped
    expect(ids).toContain("c3");      // slot backfilled past c2
  });

  it("still returns topK when every candidate is a near-duplicate", async () => {
    const chunks = Array.from({ length: 5 }, (_, i) => chunk("d" + i, "I" + i, 1));
    const all: Array<[string, string]> = [];
    for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) all.push(["d" + i, "d" + j]);
    const r = await rerankResults({
      chunks, query: "q", state: state(), reranker, tuning: { ...tuning, topK: 3 },
      findNearDuplicates: async () => all,
    });
    expect(r.limited_results).toHaveLength(3);
    expect(r.limited_results[0].chunk_id).toBe("d0");
  });

  it("keeps a chunk with no chunk_id and never suppresses by it", async () => {
    // 4 candidates, topK 3: e2 is a duplicate of e0 and must lose its slot to e3,
    // while the id-less chunk is kept and never used as a suppression key.
    const chunks = [
      chunk("e0", "I0", 1),
      chunk("e2", "I2", 1),
      { ...chunk("x", "I1", 1), chunk_id: undefined },
      chunk("e3", "I3", 1),
    ];
    const r = await rerankResults({
      chunks: chunks as any, query: "q", state: state(), reranker, tuning: { ...tuning, topK: 3 },
      findNearDuplicates: async () => [["e0", "e2"]],
    });
    const ids = r.limited_results.map((c: any) => c.chunk_id);
    expect(r.limited_results).toHaveLength(3);
    expect(ids).toContain("e0");
    expect(ids).not.toContain("e2");            // duplicate dropped
    expect(ids).toContain(undefined);           // id-less chunk kept
    expect(ids).toContain("e3");                // freed slot backfilled
  });

  it("behaves exactly as before when no callback is supplied", async () => {
    const chunks = Array.from({ length: 6 }, (_, i) => chunk("f" + i, "I" + i, 1));
    const base = { chunks, query: "q", state: state(), reranker, tuning: { ...tuning, topK: 3 } };
    const without = await rerankResults(base);
    expect(without.limited_results.map((c: any) => c.chunk_id)).toEqual(["f0", "f1", "f2"]);
  });

  it("suppresses duplicates on the page-filter path too (three copies of page 127)", async () => {
    // The motivating case from the design spec: an explicit page lookup where the page
    // exists three times under different filenames. The page filter used to overwrite
    // limited_results with a plain slice, which bypassed suppression entirely.
    const chunks = Array.from({ length: 5 }, (_, i) =>
      chunk("p" + i, "I" + i, 1, { chunk_metadata: { page: 127 } }),
    );
    const r = await rerankResults({
      chunks, query: "q", state: state({ userRequestedPage: 127 }), reranker,
      tuning: { ...tuning, topK: 3 },
      findNearDuplicates: async () => [["p0", "p1"], ["p0", "p2"], ["p1", "p2"]],
    });
    const ids = r.limited_results.map((c: any) => c.chunk_id);
    expect(ids).toHaveLength(3);
    expect(ids).toContain("p0");      // best-scoring copy survives
    expect(ids).not.toContain("p1");  // its near-duplicates lose their slots
    expect(ids).not.toContain("p2");
    expect(ids).toContain("p3");      // freed slots carry different content
    expect(ids).toContain("p4");
  });
});

describe("rerankResults — item_fields", () => {
  // Item A has two consecutive chunks (one group); only its second chunk carries the
  // fields, so the group must take them from whichever chunk has them. Item B has none.
  const input = () => [
    chunk("a1", "A", 1, { chunk_hybrid_score: 0.9 }),
    chunk("a2", "A", 2, { chunk_hybrid_score: 0.9, item_fields: { price: "12.5", in_stock: false } }),
    chunk("b1", "B", 1, { chunk_hybrid_score: 0.5 }),
  ];
  const byItem = (results: any[]) => Object.fromEntries(results.map((r) => [r.item_id, r]));

  it("without a reranker: keeps the group's item_fields and adds no key to a group without them", async () => {
    const r = await rerankResults({ chunks: input(), query: "q", state: state(), tuning });
    const out = byItem(r.limited_results);
    expect(out.A.chunk_content).toBe("ca1\nca2");
    expect(out.A.item_fields).toEqual({ price: "12.5", in_stock: false });
    expect("item_fields" in out.B).toBe(false);
  });

  it("with a reranker: keeps item_fields on the results, while the reranker input is unchanged", async () => {
    const rerank = jest.fn(async (_q: string, items: any[]) =>
      items.map((it, i) => ({ ...it, rerank_score: 0.9 - i * 0.1 })));
    const r = await rerankResults({ chunks: input(), query: "q", state: state(), reranker: { model: "m", rerank } as any, tuning });
    const out = byItem(r.limited_results);
    expect(out.A.item_fields).toEqual({ price: "12.5", in_stock: false });
    expect("item_fields" in out.B).toBe(false);
    // The reranker builds its documents from item_name and chunk_content only.
    const sent = rerank.mock.calls[0]![1] as any[];
    expect(sent.map((o) => [o.item_name, o.chunk_content])).toEqual([["item A", "ca1\nca2"], ["item B", "cb1"]]);
  });

  it("without item_fields anywhere: the result objects have exactly the previous keys", async () => {
    const r = await rerankResults({ chunks: [chunk("b1", "B", 1)], query: "q", state: state(), tuning });
    expect(Object.keys(r.limited_results[0]!).sort()).toEqual([
      "chunk_content", "chunk_created_at", "chunk_id", "chunk_index", "chunk_metadata", "chunk_source",
      "chunk_updated_at", "context", "item_created_at", "item_external_id", "item_id", "item_name",
      "item_updated_at",
    ]);
  });
});
