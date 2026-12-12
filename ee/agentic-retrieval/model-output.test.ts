import { slimRetrievalOutput, buildRetrievalModelOutput } from "./model-output";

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
    const out = buildRetrievalModelOutput((n) => seen.push(n))({ result: JSON.stringify(fullOutput) });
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
    const fn = buildRetrievalModelOutput(onSaved);
    expect(fn({ result: "The user must preselect items" })).toEqual({ type: "json", value: { result: "The user must preselect items" } });
    expect(fn("plain")).toEqual({ type: "text", value: "plain" });
    expect(fn(undefined)).toEqual({ type: "json", value: null });
    expect(fn({ toolCallId: "t", input: {}, output: undefined })).toEqual({ type: "json", value: null });
    expect(onSaved).not.toHaveBeenCalled();
  });
});
