import Perplexity from "@perplexity-ai/perplexity_ai";
import { WebSearchKeyError, type WebSearchProvider } from "./types";

const MAX_RETRIES = 3;

export const perplexityProvider: WebSearchProvider = {
  id: "perplexity",
  label: "Perplexity",
  async search({ query, recency, domains, apiKey }) {
    const client = new Perplexity({ apiKey });

    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        const result = await client.chat.completions.create({
          messages: [{ role: "user", content: `${query}` }],
          model: "sonar-pro",
          web_search_options: {
            ...(domains.length > 0 ? { search_domain_filter: domains } : {}),
            ...(recency ? { search_recency_filter: recency } : {}),
            user_location: { country: "CH" },
          },
        });

        if (!result || !result.choices[0]) {
          throw new Error("No content returned from internet search.");
        }

        // Replace [1] [2] ... with the JSON of the matching search result ([1] is index 0).
        const text = result.choices[0].message.content as string;
        const content = text.replace(/(\[([1-9][0-9]*)\])/g, (match, _p1, p2) => {
          const index = parseInt(p2) - 1;
          if (!result.search_results || !result.search_results[index]) return match;
          return JSON.stringify({
            url: result.search_results[index].url,
            title: result.search_results[index].title,
            snippet: result.search_results[index].snippet,
          });
        });
        const results = (result.search_results ?? []).map((r: any) => ({
          url: r.url,
          title: r.title,
          snippet: r.snippet,
        }));
        return { content, results };
      } catch (error) {
        if (
          error instanceof Perplexity.AuthenticationError ||
          error instanceof Perplexity.PermissionDeniedError ||
          (error as { status?: number } | null)?.status === 401 ||
          (error as { status?: number } | null)?.status === 403
        ) {
          throw new WebSearchKeyError("Perplexity rejected the API key.");
        }
        if (error instanceof Perplexity.RateLimitError && attempt < MAX_RETRIES - 1) {
          const delay = Math.pow(2, attempt) * 1000 + Math.random() * 1000;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        throw error;
      }
    }
    throw new Error("Max retries exceeded for perplexity research for query.");
  },
};
