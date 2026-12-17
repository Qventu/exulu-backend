import { braveProvider } from "./brave";
import { tavilyProvider } from "./tavily";
import { WebSearchKeyError } from "./types";

const KEY = "sk-test-key";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const mockFetch = (res: Response) => jest.fn(async () => res) as unknown as jest.MockedFunction<typeof fetch>;

describe("tavily", () => {
  it("sends the key as a bearer token and maps results to url/title/snippet", async () => {
    const f = mockFetch(json({ answer: "Short answer", results: [{ url: "https://a.test", title: "A", content: "aa" }] }));
    const out = await tavilyProvider.search({ query: "q", domains: [], apiKey: KEY, fetchImpl: f });
    const [url, init] = (f as any).mock.calls[0];
    expect(url).toBe("https://api.tavily.com/search");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(String(url)).not.toContain(KEY);
    expect(out.results).toEqual([{ url: "https://a.test", title: "A", snippet: "aa" }]);
    expect(out.content).toBe("Short answer");
  });

  it("falls back to a numbered list without an answer", async () => {
    const f = mockFetch(json({ results: [{ url: "https://a.test", title: "A", content: "aa" }] }));
    const out = await tavilyProvider.search({ query: "q", domains: [], apiKey: KEY, fetchImpl: f });
    expect(out.content).toBe("1. A — https://a.test — aa");
  });

  it("sends recency and domains in the supported fields", async () => {
    const f = mockFetch(json({ results: [] }));
    await tavilyProvider.search({ query: "q", recency: "week", domains: ["a.test"], apiKey: KEY, fetchImpl: f });
    const body = JSON.parse((f as any).mock.calls[0][1].body);
    expect(body.time_range).toBe("week");
    expect(body.include_domains).toEqual(["a.test"]);
  });

  it("leaves out recency and domain filters that are not set", async () => {
    const f = mockFetch(json({ results: [] }));
    await tavilyProvider.search({ query: "q", domains: [], apiKey: KEY, fetchImpl: f });
    const body = JSON.parse((f as any).mock.calls[0][1].body);
    expect(body).not.toHaveProperty("time_range");
    expect(body).not.toHaveProperty("include_domains");
  });
});

describe("brave", () => {
  it("sends the key in X-Subscription-Token and maps web results", async () => {
    const f = mockFetch(json({ web: { results: [{ url: "https://b.test", title: "B", description: "bb" }] } }));
    const out = await braveProvider.search({ query: "hello", recency: "day", domains: [], apiKey: KEY, fetchImpl: f });
    const [url, init] = (f as any).mock.calls[0];
    expect(String(url)).toContain("https://api.search.brave.com/res/v1/web/search?");
    expect(String(url)).toContain("freshness=pd");
    expect(String(url)).not.toContain(KEY);
    expect(init.headers["X-Subscription-Token"]).toBe(KEY);
    expect(out.results).toEqual([{ url: "https://b.test", title: "B", snippet: "bb" }]);
    expect(out.content).toBe("1. B — https://b.test — bb");
  });

  it("has no domain field, so domains become site: operators in q and no unknown param is sent", async () => {
    const f = mockFetch(json({ web: { results: [] } }));
    await braveProvider.search({ query: "hello", domains: ["a.test", "b.test"], apiKey: KEY, fetchImpl: f });
    const u = new URL(String((f as any).mock.calls[0][0]));
    expect(u.searchParams.get("q")).toBe("hello (site:a.test OR site:b.test)");
    expect([...u.searchParams.keys()].sort()).toEqual(["count", "q"]);
  });
});

describe.each([
  ["tavily", tavilyProvider, "Tavily"],
  ["brave", braveProvider, "Brave Search"],
] as const)("%s errors", (_n, provider, label) => {
  it.each([401, 403])("a %i throws WebSearchKeyError naming the provider", async (status) => {
    const f = mockFetch(json({ error: KEY }, status));
    const err: any = await provider.search({ query: "q", domains: [], apiKey: KEY, fetchImpl: f }).catch((e) => e);
    expect(err).toBeInstanceOf(WebSearchKeyError);
    expect(err.message).toBe(`${label} rejected the API key.`);
    expect(err.message).not.toContain(KEY);
  });

  it("a 500 throws an error naming the provider and status, without the key", async () => {
    const f = mockFetch(json({ error: KEY }, 500));
    const err: any = await provider.search({ query: "q", domains: [], apiKey: KEY, fetchImpl: f }).catch((e) => e);
    expect(err).not.toBeInstanceOf(WebSearchKeyError);
    expect(err.message).toContain(label);
    expect(err.message).toContain("500");
    expect(err.message).not.toContain(KEY);
  });
});

describe.each([
  ["tavily", tavilyProvider, "Tavily"],
  ["brave", braveProvider, "Brave Search"],
] as const)("%s timeout", (_n, provider, label) => {
  it.each(["TimeoutError", "AbortError"])("a %s names the provider and passes an abort signal", async (name) => {
    const f = jest.fn(async () => {
      const e = new Error("The operation was aborted due to timeout");
      e.name = name;
      throw e;
    }) as unknown as jest.MockedFunction<typeof fetch>;
    const err: any = await provider.search({ query: "q", domains: [], apiKey: KEY, fetchImpl: f }).catch((e) => e);
    expect(err.message).toBe(`${label} did not answer in time.`);
    expect((f as any).mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("an unrelated network failure is passed on unchanged", async () => {
    const f = jest.fn(async () => {
      throw new Error("socket hang up");
    }) as unknown as jest.MockedFunction<typeof fetch>;
    const err: any = await provider.search({ query: "q", domains: [], apiKey: KEY, fetchImpl: f }).catch((e) => e);
    expect(err.message).toBe("socket hang up");
  });
});

describe("perplexity key rejection", () => {
  const create = jest.fn();
  beforeEach(() => {
    jest.resetModules();
    create.mockReset();
  });

  const load = () => {
    jest.doMock("@perplexity-ai/perplexity_ai", () => {
      class PerplexityError extends Error {}
      class APIError extends PerplexityError {
        status: number;
        constructor(status: number, message: string) {
          super(message);
          this.status = status;
        }
      }
      class AuthenticationError extends APIError {}
      class PermissionDeniedError extends APIError {}
      class RateLimitError extends APIError {}
      const Perplexity: any = function () {
        return { chat: { completions: { create } } };
      };
      Perplexity.AuthenticationError = AuthenticationError;
      Perplexity.PermissionDeniedError = PermissionDeniedError;
      Perplexity.RateLimitError = RateLimitError;
      Perplexity.__classes = { AuthenticationError, PermissionDeniedError, APIError };
      return { __esModule: true, default: Perplexity };
    });
    const Perplexity = require("@perplexity-ai/perplexity_ai").default;
    const { perplexityProvider } = require("./perplexity");
    const { WebSearchKeyError: KeyError } = require("./types");
    return { Perplexity, perplexityProvider, KeyError };
  };

  it.each(["AuthenticationError", "PermissionDeniedError"])("a %s becomes a WebSearchKeyError without the key", async (cls) => {
    const { Perplexity, perplexityProvider, KeyError } = load();
    create.mockRejectedValue(new Perplexity.__classes[cls](401, `401 {"error":"bad key ${KEY}"}`));
    const err: any = await perplexityProvider.search({ query: "q", domains: [], apiKey: KEY }).catch((e: any) => e);
    expect(err).toBeInstanceOf(KeyError);
    expect(err.message).toBe("Perplexity rejected the API key.");
    expect(err.message).not.toContain(KEY);
  });

  it("a plain error with status 403 also becomes a WebSearchKeyError", async () => {
    const { perplexityProvider, KeyError } = load();
    create.mockRejectedValue(Object.assign(new Error(`403 ${KEY}`), { status: 403 }));
    const err: any = await perplexityProvider.search({ query: "q", domains: [], apiKey: KEY }).catch((e: any) => e);
    expect(err).toBeInstanceOf(KeyError);
    expect(err.message).not.toContain(KEY);
  });

  it("other errors are rethrown unchanged", async () => {
    const { perplexityProvider, KeyError } = load();
    create.mockRejectedValue(Object.assign(new Error("500 boom"), { status: 500 }));
    const err: any = await perplexityProvider.search({ query: "q", domains: [], apiKey: KEY }).catch((e: any) => e);
    expect(err).not.toBeInstanceOf(KeyError);
    expect(err.message).toBe("500 boom");
  });
});
