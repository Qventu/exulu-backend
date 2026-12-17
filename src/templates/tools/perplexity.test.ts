const mockPerplexity = jest.fn();
const mockTavily = jest.fn();
jest.mock("./web-search/perplexity", () => ({
  perplexityProvider: { id: "perplexity", label: "Perplexity", search: (...a: any[]) => mockPerplexity(...a) },
}));
jest.mock("./web-search/tavily", () => ({
  tavilyProvider: { id: "tavily", label: "Tavily", search: (...a: any[]) => mockTavily(...a) },
}));

import { perplexityTools } from "./perplexity";

const run = (input: Record<string, unknown>) => (perplexityTools[0] as any).tool.execute(input, {}) as Promise<any>;

const RESULTS = [
  { url: "https://a.test", title: "A", snippet: "aa" },
  { url: "https://b.test", title: "B", snippet: "bb" },
];

describe("internet_search execute", () => {
  beforeEach(() => {
    mockPerplexity.mockReset().mockResolvedValue({ content: "the answer", results: RESULTS });
    mockTavily.mockReset().mockResolvedValue({ content: "tavily answer", results: RESULTS });
  });

  it("returns result as JSON with content, citations equal to the result URLs, and search_results", async () => {
    const out = await run({ query: "q", toolVariablesConfig: { api_key: "k" } });
    expect(Object.keys(out)).toEqual(["result"]);
    expect(JSON.parse(out.result)).toEqual({
      content: "the answer",
      citations: ["https://a.test", "https://b.test"],
      search_results: RESULTS,
    });
  });

  it("a missing key throws an error that names the provider", async () => {
    await expect(run({ query: "q", toolVariablesConfig: { provider: "tavily" } })).rejects.toThrow("Tavily needs an API key.");
    await expect(run({ query: "q", toolVariablesConfig: {} })).rejects.toThrow("Perplexity needs an API key.");
    expect(mockTavily).not.toHaveBeenCalled();
  });

  it("a config with only perplexity_api_key searches with Perplexity and that key", async () => {
    await run({ query: "q", search_recency_filter: "week", toolVariablesConfig: { perplexity_api_key: "old-key" } });
    expect(mockPerplexity).toHaveBeenCalledWith({ query: "q", recency: "week", domains: [], apiKey: "old-key" });
    expect(mockTavily).not.toHaveBeenCalled();
  });

  it("a config with provider tavily and api_key searches with Tavily", async () => {
    await run({
      query: "q",
      toolVariablesConfig: { provider: "tavily", api_key: "tav-key", search_domain_filter: "a.test" },
    });
    expect(mockTavily).toHaveBeenCalledWith({ query: "q", recency: undefined, domains: ["a.test"], apiKey: "tav-key" });
    expect(mockPerplexity).not.toHaveBeenCalled();
  });
});
