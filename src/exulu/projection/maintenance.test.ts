import { needsFit, projectionOptions, startProjectionTimer } from "./maintenance";

describe("automatic projection policy", () => {
  it("fits at 20 chunks and every 25% of population growth, including above the sample cap", () => {
    const policy = projectionOptions();
    expect(needsFit(19, 0, policy)).toBe(false);
    expect(needsFit(20, 0, policy)).toBe(true);
    expect(needsFit(24, 20, policy)).toBe(false);
    expect(needsFit(25, 20, policy)).toBe(true);
    expect(needsFit(12499, 10000, policy)).toBe(false);
    expect(needsFit(12500, 10000, policy)).toBe(true);
  });

  it("allows smaller pools and protects against an unbounded or endless scan", () => {
    expect(needsFit(10, 0, projectionOptions({ minChunks: 10 }))).toBe(true);
    for (const settings of [
      { sample: 10 },
      { intervalMs: 1 },
      { minChunks: 1 },
      { refitGrowth: 0 },
      { sample: 100000 },
    ])
      expect(() => projectionOptions(settings)).toThrow();
  });

  it("does not overlap timer passes or leave a pending scan after stop", async () => {
    jest.useFakeTimers();
    try {
      let finish!: () => void;
      const scan = jest.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const stop = startProjectionTimer(scan, 10_000);
      jest.advanceTimersByTime(20_000);
      expect(scan).toHaveBeenCalledTimes(1);
      finish();
      await Promise.resolve();
      jest.advanceTimersByTime(10_000);
      expect(scan).toHaveBeenCalledTimes(2);
      finish();
      stop();
      jest.advanceTimersByTime(20_000);
      expect(scan).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
