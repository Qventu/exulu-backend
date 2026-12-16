import { needsFit, projectionOptions } from "./maintenance";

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

  it("allows smaller pools and bounds the fit size", () => {
    expect(needsFit(10, 0, projectionOptions({ minChunks: 10 }))).toBe(true);
    for (const settings of [
      { sample: 10 },
      { minChunks: 1 },
      { refitGrowth: 0 },
      { sample: 100000 },
    ])
      expect(() => projectionOptions(settings)).toThrow();
  });
});
