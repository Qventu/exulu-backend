import { finishTurnMetadata } from "./turn-metadata";

describe("finishTurnMetadata — what the assistant message records when a turn finishes", () => {
  const totalUsage = { totalTokens: 1200, reasoningTokens: 0, inputTokens: 1000, outputTokens: 200, cachedInputTokens: 50 };

  it("keeps the token counters and adds the wall-clock duration of the turn", () => {
    const meta = finishTurnMetadata({ totalUsage, startedAt: 1_000, now: 43_500 });
    expect(meta).toEqual({ ...totalUsage, durationMs: 42_500 });
  });

  it("never reports a negative duration", () => {
    expect(finishTurnMetadata({ totalUsage, startedAt: 5_000, now: 4_000 }).durationMs).toBe(0);
  });

  it("carries the optimization snapshot with its five keys when given, and omits it otherwise", () => {
    const optimization = { enabled: false, saved: { slim_search_output: 12 }, systemTokens: 1, toolTokens: 2, steps: 3 };
    const meta = finishTurnMetadata({ totalUsage, startedAt: 0, now: 1, optimization });
    expect(Object.keys(meta.optimization!).sort()).toEqual(["enabled", "saved", "steps", "systemTokens", "toolTokens"]);
    expect(meta.optimization).toEqual(optimization);
    expect("optimization" in finishTurnMetadata({ totalUsage, startedAt: 0, now: 1 })).toBe(false);
  });
});
