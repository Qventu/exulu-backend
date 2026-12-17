// The Sidekick's own search entry, from the agent definition to the key the provider receives.
jest.mock("@EE/agentic-retrieval/pipeline/index", () => ({
  createAgenticRetrievalTool: jest.fn(),
}));

let mockVariableRow: { value: string; encrypted: boolean } | undefined;
let mockVariableQuery: unknown;
jest.mock("@SRC/postgres/client", () => ({
  postgresClient: async () => ({
    db: {
      from: () => ({
        where: (q: unknown) => {
          mockVariableQuery = q;
          return { first: async () => mockVariableRow };
        },
      }),
    },
  }),
}));

import CryptoJS from "crypto-js";
import type { ExuluConfig } from "@SRC/exulu/app/index";
import { hydrateVariables } from "@SRC/templates/tools/convert-exulu-tools-to-ai-sdk-tools";
import { resolveInternetSearchConfig } from "@SRC/templates/tools/web-search";
import { buildSidekickAgent } from "./agent";

const config = { workers: { enabled: false }, MCP: { enabled: false } } as unknown as ExuluConfig;

describe("the Sidekick's web search entry", () => {
  const secret = process.env.NEXTAUTH_SECRET;
  beforeAll(() => {
    process.env.NEXTAUTH_SECRET = "test-secret";
  });
  afterAll(() => {
    process.env.NEXTAUTH_SECRET = secret;
  });

  it("hydrates into a config that resolves to the chosen provider and the decrypted key", async () => {
    mockVariableRow = { value: CryptoJS.AES.encrypt("tvly-real-key", "test-secret").toString(), encrypted: true };
    const agent = buildSidekickAgent(config, {
      webSearch: { provider: "tavily", variable: "SEARCH_KEY" },
      webSearchSource: "database",
      recommendedModel: null,
      recommendedModelSource: "none",
    });
    const entry = agent.tools!.find((t) => t.id === "internet_search")!;
    expect(entry.config).toEqual([
      { name: "provider", type: "string", variable: "tavily" },
      { name: "api_key", type: "variable", variable: "SEARCH_KEY" },
    ]);

    const hydrated = await hydrateVariables(entry as any);
    expect(mockVariableQuery).toEqual({ name: "SEARCH_KEY" });
    // The same reduce the tool converter applies before calling execute.
    const toolVariablesConfig = hydrated.config.reduce((acc: Record<string, unknown>, row: any) => {
      acc[row.name] = row.value;
      return acc;
    }, {});
    const resolved = resolveInternetSearchConfig(toolVariablesConfig);
    expect(resolved.provider.id).toBe("tavily");
    expect(resolved.apiKey).toBe("tvly-real-key");
  });
});
