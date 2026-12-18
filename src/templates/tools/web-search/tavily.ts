// Docs: https://docs.tavily.com/documentation/api-reference/endpoint/search
// POST https://api.tavily.com/search, Authorization: Bearer <key>; body: query,
// time_range (day|week|month|year), include_domains[], include_answer, max_results.
import {
  fetchWithTimeout,
  numberedResultList,
  WebSearchKeyError,
  type WebSearchProvider,
  type WebSearchResult,
} from "./types";

export const tavilyProvider: WebSearchProvider = {
  id: "tavily",
  label: "Tavily",
  async search({ query, recency, domains, apiKey, fetchImpl }) {
    const doFetch = fetchImpl ?? fetch;
    const response = await fetchWithTimeout(doFetch, "Tavily", "https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        query,
        include_answer: true,
        max_results: 5,
        ...(recency ? { time_range: recency } : {}),
        ...(domains.length > 0 ? { include_domains: domains } : {}),
      }),
    });
    if (response.status === 401 || response.status === 403) {
      throw new WebSearchKeyError("Tavily rejected the API key.");
    }
    if (!response.ok) {
      throw new Error(`Tavily search failed with status ${response.status}.`);
    }
    const body: any = await response.json();
    const results: WebSearchResult[] = (Array.isArray(body?.results) ? body.results : []).map(
      (r: any) => ({
        url: String(r?.url ?? ""),
        title: String(r?.title ?? ""),
        snippet: String(r?.content ?? ""),
      }),
    );
    const answer = typeof body?.answer === "string" ? body.answer.trim() : "";
    return { content: answer || numberedResultList(results), results };
  },
};
