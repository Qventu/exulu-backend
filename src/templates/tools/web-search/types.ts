export const WEB_SEARCH_PROVIDERS = ["perplexity", "tavily", "brave"] as const;
export type WebSearchProviderId = (typeof WEB_SEARCH_PROVIDERS)[number];
export type WebSearchRecency = "day" | "week" | "month" | "year";
export type WebSearchResult = { url: string; title: string; snippet: string };
export type WebSearchOutput = { content: string; results: WebSearchResult[] };

export type WebSearchProvider = {
  id: WebSearchProviderId;
  label: string;
  search(input: {
    query: string;
    recency?: WebSearchRecency;
    domains: string[];
    apiKey: string;
    fetchImpl?: typeof fetch;
  }): Promise<WebSearchOutput>;
};

/** Thrown when a provider rejects or lacks a key. The message never contains the key. */
export class WebSearchKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebSearchKeyError";
  }
}

/** Numbered `title — url — snippet` list, used when a provider gives no short answer. */
export const numberedResultList = (results: WebSearchResult[]): string =>
  results.map((r, i) => `${i + 1}. ${r.title} — ${r.url} — ${r.snippet}`).join("\n");
