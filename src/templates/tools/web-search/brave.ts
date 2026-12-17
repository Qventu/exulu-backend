// Docs: https://api-dashboard.search.brave.com/app/documentation/web-search/query
// GET https://api.search.brave.com/res/v1/web/search, header X-Subscription-Token: <key>;
// params q, freshness (pd|pw|pm|py), count. No domain parameter: domains go into q as `site:`.
import {
  fetchWithTimeout,
  numberedResultList,
  WebSearchKeyError,
  type WebSearchProvider,
  type WebSearchRecency,
  type WebSearchResult,
} from "./types";

const FRESHNESS: Record<WebSearchRecency, string> = { day: "pd", week: "pw", month: "pm", year: "py" };

export const braveProvider: WebSearchProvider = {
  id: "brave",
  label: "Brave Search",
  async search({ query, recency, domains, apiKey, fetchImpl }) {
    const doFetch = fetchImpl ?? fetch;
    const sites = domains.map((d) => `site:${d}`).join(" OR ");
    const q = domains.length > 0 ? `${query} (${sites})` : query;
    const params = new URLSearchParams({ q, count: "5" });
    if (recency) params.set("freshness", FRESHNESS[recency]);
    const response = await fetchWithTimeout(doFetch, "Brave Search", `https://api.search.brave.com/res/v1/web/search?${params}`, {
      method: "GET",
      headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
    });
    if (response.status === 401 || response.status === 403) {
      throw new WebSearchKeyError("Brave Search rejected the API key.");
    }
    if (!response.ok) {
      throw new Error(`Brave Search failed with status ${response.status}.`);
    }
    const body: any = await response.json();
    const results: WebSearchResult[] = (Array.isArray(body?.web?.results) ? body.web.results : []).map(
      (r: any) => ({
        url: String(r?.url ?? ""),
        title: String(r?.title ?? ""),
        snippet: String(r?.description ?? ""),
      }),
    );
    return { content: numberedResultList(results), results };
  },
};
