import type { ExuluConfig } from "@SRC/exulu/app/index";

import { PROTECTED_CONFIG_KEYS } from "@SRC/exulu/protected-config-keys";

import { parseSidekickSettings, resolveSidekickSettings, SIDEKICK_SETTINGS_KEY } from "./settings";

test("the Sidekick settings row is a protected config key", () => {
  expect(PROTECTED_CONFIG_KEYS).toContain(SIDEKICK_SETTINGS_KEY);
});

const config = (sidekick?: { internetSearchVariable?: string; recommendedModel?: string }) =>
  ({ sidekick }) as unknown as ExuluConfig;

describe("resolveSidekickSettings", () => {
  it("stored web search beats the code-level variable", async () => {
    const resolved = await resolveSidekickSettings(config({ internetSearchVariable: "CODE_KEY" }), {
      webSearch: { provider: "tavily", variable: "stored_key" },
    });
    expect(resolved.webSearch).toEqual({ provider: "tavily", variable: "stored_key" });
    expect(resolved.webSearchSource).toBe("database");
  });

  it("only the code-level variable -> perplexity with source code", async () => {
    const resolved = await resolveSidekickSettings(config({ internetSearchVariable: "CODE_KEY" }), {});
    expect(resolved.webSearch).toEqual({ provider: "perplexity", variable: "CODE_KEY" });
    expect(resolved.webSearchSource).toBe("code");
  });

  it("neither -> null with source none", async () => {
    const resolved = await resolveSidekickSettings(config(), {});
    expect(resolved).toEqual({
      webSearch: null,
      webSearchSource: "none",
      recommendedModel: null,
      recommendedModelSource: "none",
    });
  });

  it("stored model beats config.sidekick.recommendedModel", async () => {
    const resolved = await resolveSidekickSettings(config({ recommendedModel: "code-model" }), {
      recommendedModel: "stored-model",
    });
    expect(resolved.recommendedModel).toBe("stored-model");
    expect(resolved.recommendedModelSource).toBe("database");
  });

  it("a stored null falls back to the code value", async () => {
    const resolved = await resolveSidekickSettings(
      config({ recommendedModel: "code-model", internetSearchVariable: "CODE_KEY" }),
      { recommendedModel: null, webSearch: null },
    );
    expect(resolved.recommendedModel).toBe("code-model");
    expect(resolved.recommendedModelSource).toBe("code");
    expect(resolved.webSearch).toEqual({ provider: "perplexity", variable: "CODE_KEY" });
    expect(resolved.webSearchSource).toBe("code");
  });
});

describe("parseSidekickSettings", () => {
  it("drops an unknown provider, an empty variable name and a non-string model, and accepts a JSON string as well as an object", () => {
    expect(parseSidekickSettings({ webSearch: { provider: "bing", variable: "k" }, recommendedModel: 5 })).toEqual({});
    expect(parseSidekickSettings({ webSearch: { provider: "brave", variable: "  " } })).toEqual({});
    expect(parseSidekickSettings({ webSearch: { provider: "brave", variable: "k" }, recommendedModel: "m" })).toEqual({
      webSearch: { provider: "brave", variable: "k" },
      recommendedModel: "m",
    });
    expect(parseSidekickSettings(JSON.stringify({ recommendedModel: "m2" }))).toEqual({ recommendedModel: "m2" });
  });

  it("never throws on garbage", () => {
    for (const raw of ["{not json", null, undefined, 4, [], "null"]) {
      expect(() => parseSidekickSettings(raw)).not.toThrow();
      expect(parseSidekickSettings(raw)).toEqual({});
    }
  });
});
