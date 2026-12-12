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
