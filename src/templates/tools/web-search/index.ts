import { braveProvider } from "./brave";
import { perplexityProvider } from "./perplexity";
import { tavilyProvider } from "./tavily";
import { WEB_SEARCH_PROVIDERS, type WebSearchProvider, type WebSearchProviderId } from "./types";

export * from "./types";

const PROVIDERS: Record<WebSearchProviderId, WebSearchProvider> = {
  perplexity: perplexityProvider,
  tavily: tavilyProvider,
  brave: braveProvider,
};

export const isWebSearchProviderId = (v: unknown): v is WebSearchProviderId =>
  typeof v === "string" && (WEB_SEARCH_PROVIDERS as readonly string[]).includes(v);

/** Unknown or empty ids fall back to Perplexity. */
export const getWebSearchProvider = (id: unknown): WebSearchProvider =>
  isWebSearchProviderId(id) ? PROVIDERS[id] : PROVIDERS.perplexity;

const asString = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export const resolveInternetSearchConfig = (
  toolVariablesConfig: Record<string, unknown>,
): { provider: WebSearchProvider; apiKey: string | undefined; domains: string[] } => {
  const provider = getWebSearchProvider(asString(toolVariablesConfig.provider));
  // `perplexity_api_key` is the row agents saved before the provider choice existed.
  const apiKey = asString(toolVariablesConfig.api_key) || asString(toolVariablesConfig.perplexity_api_key);
  const domains = asString(toolVariablesConfig.search_domain_filter)
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  return { provider, apiKey: apiKey || undefined, domains };
};
