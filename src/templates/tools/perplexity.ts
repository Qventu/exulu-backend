import { ExuluTool } from "@SRC/exulu/tool";
import z from "zod";
import { resolveInternetSearchConfig, WebSearchKeyError } from "./web-search";

/**
 * This tool's display name — exported so the sanitized key it maps to (used
 * by claim-check's finish-metadata to detect that a turn drew on web results
 * the check will never see) breaks loudly on a rename instead of silently
 * turning that detection off.
 */
export const INTERNET_SEARCH_TOOL_NAME = "Internet Search";

const internetSearchTool = new ExuluTool({
  id: "internet_search",
  name: INTERNET_SEARCH_TOOL_NAME,
  description: "Search the internet for information.",
  inputSchema: z.object({
    query: z.string().describe("The query to the tool."),
    search_recency_filter: z
      .enum(["day", "week", "month", "year"])
      .optional()
      .describe("The recency filter for the search, can be day, week, month or year."),
  }),
  category: "internet_search",
  type: "web_search",
  config: [
    {
      name: "provider",
      description: "The search provider: perplexity, tavily or brave.",
      type: "string",
      default: "perplexity",
    },
    {
      name: "api_key",
      description: "The API key of the chosen search provider.",
      type: "variable",
      default: "",
    },
    {
      name: "automatic_web_search",
      description: "Send web queries to the search provider without asking each time for this agent. Applies to everyone who uses it.",
      type: "boolean",
      default: false,
    },
    {
      name: "search_domain_filter",
      description: "Comma seperated domain filter for the search.",
      type: "string",
      default: "",
    },
  ],
  execute: async ({ query, search_recency_filter, toolVariablesConfig }: any) => {
    const { provider, apiKey, domains } = resolveInternetSearchConfig(toolVariablesConfig ?? {});
    if (!apiKey) {
      throw new WebSearchKeyError(`${provider.label} needs an API key.`);
    }
    const recency = ["day", "week", "month", "year"].includes(search_recency_filter)
      ? search_recency_filter
      : undefined;

    const { content, results } = await provider.search({ query, recency, domains, apiKey });

    return {
      result: JSON.stringify({
        content,
        citations: results.map((r) => r.url),
        search_results: results,
      }),
    };
  },
});

export const perplexityTools = [internetSearchTool];
