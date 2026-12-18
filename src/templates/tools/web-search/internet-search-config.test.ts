import { resolveInternetSearchConfig } from "./index";

describe("resolveInternetSearchConfig", () => {
  it("no provider row -> perplexity", () => {
    expect(resolveInternetSearchConfig({ api_key: "k" }).provider.id).toBe("perplexity");
  });
  it("uses the chosen provider", () => {
    expect(resolveInternetSearchConfig({ provider: "tavily", api_key: "k" }).provider.id).toBe("tavily");
    expect(resolveInternetSearchConfig({ provider: "brave", api_key: "k" }).provider.id).toBe("brave");
  });
  it("api_key wins over perplexity_api_key", () => {
    expect(resolveInternetSearchConfig({ api_key: "new", perplexity_api_key: "old" }).apiKey).toBe("new");
  });
  it("only perplexity_api_key (an agent saved before this change) -> perplexity with that key", () => {
    const r = resolveInternetSearchConfig({ perplexity_api_key: "old" });
    expect(r.provider.id).toBe("perplexity");
    expect(r.apiKey).toBe("old");
  });
  it("no key at all -> undefined", () => {
    expect(resolveInternetSearchConfig({}).apiKey).toBeUndefined();
  });
  it("unknown provider value -> perplexity", () => {
    expect(resolveInternetSearchConfig({ provider: "bing" }).provider.id).toBe("perplexity");
  });
  it("domains are split and trimmed; empty filter -> []", () => {
    expect(resolveInternetSearchConfig({ search_domain_filter: " a.test , b.test,," }).domains).toEqual(["a.test", "b.test"]);
    expect(resolveInternetSearchConfig({ search_domain_filter: "" }).domains).toEqual([]);
    expect(resolveInternetSearchConfig({}).domains).toEqual([]);
  });
});
