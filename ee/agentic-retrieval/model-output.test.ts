import { slimRetrievalOutput, buildRetrievalModelOutput, capChunks } from "./model-output";

const fullOutput = {
  chunks: [
    {
      rerank_score: 0.9,
      context: { id: "ctx", name: "Docs" },
      item_name: "doc.pdf",
      chunk_updated_at: "2026-01-02",
      chunk_content: "alpha",
      chunk_created_at: "2026-01-01",
      item_created_at: "2025-01-01",
      chunk_id: "c1",
      chunk_index: 0,
      item_id: "i1",
      chunk_metadata: { page: 1 },
      item_updated_at: "2026-01-03",
    },
    { chunk_content: "beta", chunk_id: "c2", chunk_index: 1, item_id: "i2", item_name: "b.pdf", rerank_score: 0.5 },
  ],
  steps: [{ name: "search", chunks: [{ chunk_id: "c1" }] }],
  reasoning: "because",
  timings: { total: 12 },
  usage: { totalTokens: 100 },
  totalTokens: 100,
};

describe("slimRetrievalOutput", () => {
  test("keeps content and citation fields, drops the envelope", () => {
    const raw = JSON.stringify(fullOutput);
    const { text, savedChars } = slimRetrievalOutput(raw);
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed)).toEqual(["chunks"]);
    expect(parsed.chunks[0]).toMatchObject({
      chunk_content: "alpha",
      chunk_id: "c1",
      chunk_index: 0,
      item_id: "i1",
      item_name: "doc.pdf",
      context: { id: "ctx", name: "Docs" },
    });
    for (const k of ["rerank_score", "chunk_created_at", "chunk_updated_at", "item_created_at"]) {
      expect(parsed.chunks[0]).not.toHaveProperty(k);
    }
    expect(savedChars).toBe(raw.length - text.length);
  });

  test("key order is fixed regardless of input key order", () => {
    const { text } = slimRetrievalOutput(JSON.stringify(fullOutput));
    expect(Object.keys(JSON.parse(text).chunks[0])).toEqual([
      "chunk_content", "chunk_id", "chunk_index", "chunk_metadata",
      "item_id", "item_name", "item_updated_at", "context",
    ]);
  });

  test("chunk order is preserved", () => {
    const { text } = slimRetrievalOutput(JSON.stringify(fullOutput));
    expect(JSON.parse(text).chunks.map((c: any) => c.chunk_id)).toEqual(["c1", "c2"]);
  });

  test.each(["not json", "", JSON.stringify({ error: "x" }), JSON.stringify({ chunks: "nope" })])(
    "unexpected shape %p is returned unchanged with zero saved",
    (raw) => {
      expect(slimRetrievalOutput(raw)).toEqual({ text: raw, savedChars: 0 });
    },
  );

  test("hidden sources: chunks without ids or names are kept as they are", () => {
    const { text } = slimRetrievalOutput(
      JSON.stringify({ chunks: [{ chunk_content: "x", chunk_index: 0 }], steps: [] }),
    );
    expect(JSON.parse(text).chunks[0]).toEqual({ chunk_content: "x", chunk_index: 0 });
  });

  test("the same input always gives the same text", () => {
    const raw = JSON.stringify(fullOutput);
    expect(slimRetrievalOutput(raw).text).toBe(slimRetrievalOutput(raw).text);
  });
});

describe("slimRetrievalOutput, step-based shape stored by the older pipeline", () => {
  const stepChunk = (id: string, content: string | undefined, extra: Record<string, unknown> = {}) => ({
    ...(content !== undefined ? { chunk_content: content } : {}),
    chunk_id: id,
    chunk_index: 0,
    item_id: `item-${id}`,
    item_name: `${id}.pdf`,
    item_external_id: `ext-${id}`,
    item_updated_at: "2026-01-03",
    item_fields: { f: id },
    chunk_metadata: { page: 1 },
    chunk_source: "src",
    context: { id: "ctx", name: "Docs" },
    embedding: [0.1, 0.2, 0.3],
    chunk_cosine_distance: 0.2,
    ...extra,
  });
  const legacy = (steps: unknown[]) =>
    JSON.stringify({ chunks: [], steps, reasoning: "long reasoning ".repeat(50), timings: { total: 3 } });

  test("takes the chunks from the steps in order, keeps a duplicate chunk_id once, with all citation fields", () => {
    const raw = legacy([
      { name: "search", chunks: [stepChunk("c1", "alpha"), stepChunk("c2", "beta")] },
      { name: "rerank", chunks: [stepChunk("c2", "beta again"), stepChunk("c3", "gamma")] },
    ]);
    const { text, savedChars } = slimRetrievalOutput(raw);
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed)).toEqual(["chunks"]);
    expect(parsed.chunks.map((c: { chunk_id: string }) => c.chunk_id)).toEqual(["c1", "c2", "c3"]);
    expect(parsed.chunks[1].chunk_content).toBe("beta");
    expect(Object.keys(parsed.chunks[0])).toEqual([
      "chunk_content",
      "chunk_id",
      "chunk_index",
      "chunk_metadata",
      "chunk_source",
      "item_id",
      "item_name",
      "item_external_id",
      "item_updated_at",
      "item_fields",
      "context",
    ]);
    expect(text).not.toContain("embedding");
    expect(savedChars).toBe(raw.length - text.length);
    expect(savedChars).toBeGreaterThan(0);
  });

  test("step chunks without content are dropped, chunks without chunk_id are all kept", () => {
    const noId = (content: string) => ({ chunk_content: content, item_name: "x.pdf" });
    const raw = legacy([
      { chunks: [stepChunk("c1", undefined), stepChunk("c2", "beta"), stepChunk("c3", "")] },
      { chunks: [noId("one"), noId("one")] },
    ]);
    const parsed = JSON.parse(slimRetrievalOutput(raw).text);
    expect(parsed.chunks.map((c: { chunk_content: string }) => c.chunk_content)).toEqual(["beta", "one", "one"]);
  });

  test("a missing top-level chunks array is treated like an empty one", () => {
    const raw = JSON.stringify({ steps: [{ chunks: [stepChunk("c1", "alpha")] }] });
    expect(JSON.parse(slimRetrievalOutput(raw).text).chunks[0].chunk_content).toBe("alpha");
  });

  test("empty everywhere returns the input string unchanged", () => {
    for (const raw of [
      JSON.stringify({ chunks: [], steps: [{ chunks: [stepChunk("c1", undefined)] }, { chunks: [] }] }),
      JSON.stringify({ chunks: [], steps: [] }),
      JSON.stringify({ chunks: [] }),
    ]) {
      expect(slimRetrievalOutput(raw)).toEqual({ text: raw, savedChars: 0 });
    }
  });

  test("the same legacy input always gives the same text", () => {
    const raw = legacy([{ chunks: [stepChunk("c1", "alpha"), stepChunk("c2", "beta")] }]);
    expect(slimRetrievalOutput(raw)).toEqual(slimRetrievalOutput(raw));
    expect(slimRetrievalOutput(raw).text).toBe(slimRetrievalOutput(raw).text);
  });

  test("modern shape: step chunks without content do not change the result", () => {
    const raw = JSON.stringify(fullOutput);
    expect(JSON.parse(slimRetrievalOutput(raw).text).chunks).toHaveLength(2);
  });

  test("safety net: a result that would hold less chunk content than the input is returned unchanged", () => {
    // Top-level chunks are non-empty, so the main logic slims those only and would drop the
    // evidence that sits in a step chunk with a different chunk_id.
    const raw = JSON.stringify({
      chunks: [{ chunk_content: "alpha", chunk_id: "c1" }],
      steps: [{ chunks: [stepChunk("c9", "evidence only in a step")] }],
    });
    expect(slimRetrievalOutput(raw)).toEqual({ text: raw, savedChars: 0 });
  });

  test("safety net: the same chunk_id in top-level and steps is counted once", () => {
    const raw = JSON.stringify({
      chunks: [{ chunk_content: "alpha", chunk_id: "c1", embedding: [1, 2, 3, 4, 5, 6, 7, 8] }],
      steps: [{ chunks: [stepChunk("c1", "alpha")] }],
    });
    const { text, savedChars } = slimRetrievalOutput(raw);
    expect(JSON.parse(text).chunks[0].chunk_content).toBe("alpha");
    expect(savedChars).toBeGreaterThan(0);
  });
});

describe("buildRetrievalModelOutput", () => {
  test("reports saved tokens for a bare output", () => {
    const seen: number[] = [];
    const out = buildRetrievalModelOutput({ onSaved: (n) => seen.push(n) })({ result: JSON.stringify(fullOutput) });
    expect(out.type).toBe("text");
    expect(seen[0]).toBeGreaterThan(0);
  });

  test("accepts the SDK argument shape", () => {
    const out = buildRetrievalModelOutput()({
      toolCallId: "t",
      input: {},
      output: { result: JSON.stringify(fullOutput) },
    });
    expect(out.type).toBe("text");
    expect(JSON.parse((out as any).value)).toHaveProperty("chunks");
  });

  test("plain-message results, strings and nullish outputs get default encoding without calling onSaved", () => {
    const onSaved = jest.fn();
    const fn = buildRetrievalModelOutput({ onSaved });
    expect(fn({ result: "The user must preselect items" })).toEqual({ type: "json", value: { result: "The user must preselect items" } });
    expect(fn("plain")).toEqual({ type: "text", value: "plain" });
    expect(fn(undefined)).toEqual({ type: "json", value: null });
    expect(fn({ toolCallId: "t", input: {}, output: undefined })).toEqual({ type: "json", value: null });
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe("search result cap", () => {
  const scored = (n: number, size = 400) =>
    Array.from({ length: n }, (_, i) => ({
      chunk_content: `hit${i}-`.padEnd(size, "x"),
      chunk_id: `c${i}`,
      chunk_index: i,
      item_id: `i${i}`,
      rerank_score: 1 - i * 0.05,
    }));
  const raw = (chunks: unknown[], extra: object = {}) => JSON.stringify({ chunks, ...extra });
  const NOTE = (n: number) =>
    `${n} lower-ranked hits were left out to save tokens. Search again with a narrower query if the answer is not in the hits above.`;
  const ids = (text: string) => JSON.parse(text).chunks.map((c: any) => c.chunk_id);

  test("keeps the best hits in original order and says how many were left out", () => {
    // Best scores are not first: shuffle so rank order differs from list order.
    const base = scored(10);
    const order = [3, 0, 7, 1, 9, 2, 5, 4, 8, 6];
    const chunks = order.map((i) => base[i]);
    const four = chunks.filter((c) => ["c0", "c1", "c2", "c3"].includes(c.chunk_id));
    const cap = Math.ceil(JSON.stringify(four.map(({ rerank_score, ...c }) => c)).length / 4);
    const out = slimRetrievalOutput(raw(chunks), { capTokens: cap });
    const parsed = JSON.parse(out.text);
    expect(ids(out.text)).toEqual(["c3", "c0", "c1", "c2"]);
    expect(parsed.omitted_hits).toBe(6);
    expect(parsed.omitted_note).toBe(NOTE(6));
    expect(Object.keys(parsed)).toEqual(["chunks", "omitted_hits", "omitted_note"]);
    expect(out.cappedChars).toBeGreaterThan(0);
  });

  test("unscored chunks survive scored ones", () => {
    const chunks = [...scored(5), { chunk_content: "memory ".padEnd(400, "m"), chunk_id: "mem", chunk_index: 9 }];
    const cap = Math.ceil(JSON.stringify(chunks.slice(0, 3).map(({ rerank_score, ...c }: any) => c)).length / 4);
    const out = slimRetrievalOutput(raw(chunks), { capTokens: cap });
    expect(ids(out.text)).toContain("mem");
    expect(ids(out.text)).toEqual(["c0", "c1", "mem"]);
  });

  test("legacy step-shaped results without scores drop from the end", () => {
    const chunks = scored(8).map(({ rerank_score, ...c }) => c);
    const cap = Math.ceil(JSON.stringify(chunks.slice(0, 5)).length / 4);
    const out = slimRetrievalOutput(JSON.stringify({ chunks: [], steps: [{ name: "s", chunks }] }), { capTokens: cap });
    expect(ids(out.text)).toEqual(["c0", "c1", "c2", "c3", "c4"]);
    expect(JSON.parse(out.text).omitted_hits).toBe(3);
  });

  test("equal scores drop the later chunk first", () => {
    const chunks = scored(6).map((c) => ({ ...c, rerank_score: 0.5 }));
    const cap = Math.ceil(JSON.stringify(chunks.slice(0, 4).map(({ rerank_score, ...c }) => c)).length / 4);
    expect(ids(slimRetrievalOutput(raw(chunks), { capTokens: cap }).text)).toEqual(["c0", "c1", "c2", "c3"]);
  });

  test("never drops below 3 chunks", () => {
    const out = slimRetrievalOutput(raw(scored(8)), { capTokens: 1 });
    expect(ids(out.text)).toEqual(["c0", "c1", "c2"]);
    expect(JSON.parse(out.text).omitted_hits).toBe(5);
  });

  test("a single chunk larger than the cap is kept whole", () => {
    const one = scored(1, 8000);
    const out = slimRetrievalOutput(raw(one), { capTokens: 100 });
    expect(JSON.parse(out.text).chunks[0].chunk_content).toBe(one[0]!.chunk_content);
    expect(JSON.parse(out.text).omitted_hits).toBeUndefined();
  });

  test("no cap, or nothing to omit, gives the same bytes as before", () => {
    const input = raw(scored(6));
    const plain = slimRetrievalOutput(input);
    expect(slimRetrievalOutput(input, {}).text).toBe(plain.text);
    expect(slimRetrievalOutput(input, { capTokens: 1_000_000 })).toEqual(plain);
    expect(plain).not.toHaveProperty("cappedChars");
    expect(slimRetrievalOutput(JSON.stringify(fullOutput), { capTokens: 1 }).text).toBe(
      slimRetrievalOutput(JSON.stringify(fullOutput)).text,
    );
  });

  test("the same input and cap give identical text", () => {
    const input = raw(scored(10));
    expect(slimRetrievalOutput(input, { capTokens: 300 }).text).toBe(slimRetrievalOutput(input, { capTokens: 300 }).text);
  });

  test("savedChars from slimming and cappedChars from the cap are reported separately", () => {
    const chunks = scored(8).map((c) => ({ ...c, junk: "j".repeat(200) }));
    const out = slimRetrievalOutput(raw(chunks), { capTokens: 300 });
    const slimmedOnly = slimRetrievalOutput(raw(chunks));
    expect(out.savedChars).toBe(slimmedOnly.savedChars);
    expect(out.cappedChars).toBeGreaterThan(0);
  });

  test("the model output hook reports capped tokens", () => {
    const seen: number[] = [];
    const out = buildRetrievalModelOutput({ onCapped: (n) => seen.push(n), capTokens: 300 })({ result: raw(scored(10)) });
    expect(JSON.parse((out as any).value).omitted_hits).toBeGreaterThan(0);
    expect(seen[0]).toBeGreaterThan(0);
  });

  test("a cap that would send more characters than it saves keeps every hit", () => {
    const chunks = [
      ...[0, 1, 2].map((i) => ({ chunk_content: `big${i}-`.padEnd(7000, "x"), chunk_id: `c${i}`, rerank_score: 0.9 - i * 0.01 })),
      { chunk_content: "tiny".padEnd(40, "y"), chunk_id: "c3", rerank_score: 0.1 },
    ];
    const uncapped = slimRetrievalOutput(raw(chunks));
    const out = slimRetrievalOutput(raw(chunks), { capTokens: 5000 });
    expect(out.text).toBe(uncapped.text);
    expect(out).not.toHaveProperty("cappedChars");
    expect(JSON.parse(out.text)).not.toHaveProperty("omitted_hits");
    expect(ids(out.text)).toEqual(["c0", "c1", "c2", "c3"]);
  });

  test("capChunks with an empty list does nothing", () => {
    expect(capChunks([], 10)).toEqual({ chunks: [], omitted: 0, savedChars: 0 });
  });
});
