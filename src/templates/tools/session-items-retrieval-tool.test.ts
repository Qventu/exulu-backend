import { truncateSearchResultItemFields } from "./session-items-retrieval-tool";

describe("truncateSearchResultItemFields", () => {
  it("cuts long item_fields strings in each context's chunks without changing the input", () => {
    const chunk = { chunk_id: "c1", chunk_content: "text", item_fields: { price: "12.5", notes: "n".repeat(600) } };
    const results = [{ context: { id: "products", name: "Products" }, chunks: [chunk] }];
    const out = truncateSearchResultItemFields(results) as any[];
    expect(out[0].chunks[0]).toEqual({ chunk_id: "c1", chunk_content: "text", item_fields: { price: "12.5", notes: "n".repeat(500) + "…" } });
    expect(out[0].context).toEqual({ id: "products", name: "Products" });
    expect(chunk.item_fields.notes).toHaveLength(600);
  });

  it("leaves results without item_fields, error strings and empty lists serialising exactly as before", () => {
    const results = [
      { context: { id: "a", name: "A" }, chunks: [{ chunk_id: "c1", chunk_content: "text" }], query: "q" },
      "Context b has no embedder configured.",
      { context: { id: "c", name: "C" }, chunks: [] },
      [],
    ];
    const out = truncateSearchResultItemFields(results);
    expect(JSON.stringify(out)).toBe(JSON.stringify(results));
    expect(out[1]).toBe(results[1]);
  });
});
