import { createProjectionEvents } from "./events";

describe("chunk change events", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("does no startup or idle work and combines a burst separately per context", async () => {
    const run = jest.fn().mockResolvedValue("unchanged");
    const changed = createProjectionEvents(undefined, run);
    await jest.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(run).not.toHaveBeenCalled();
    await changed("handbook");
    await changed("memory");
    await jest.advanceTimersByTimeAsync(4000);
    await changed("memory");
    await jest.advanceTimersByTimeAsync(1000);
    expect(run.mock.calls).toEqual([["handbook"]]);
    await jest.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(run.mock.calls).toEqual([["handbook"], ["memory"]]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("preserves one follow-up when chunks change during a fit", async () => {
    let finish!: () => void;
    const run = jest.fn().mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const changed = createProjectionEvents(undefined, run);
    await changed("memory");
    await jest.advanceTimersByTimeAsync(5000);
    await changed("memory");
    await changed("memory");
    await jest.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await jest.advanceTimersByTimeAsync(1);
    expect(run.mock.calls).toEqual([["memory"], ["memory"]]);
  });

  it("bounds retries and leaves no recurring work after a failure", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
    const run = jest.fn().mockRejectedValue(new Error("busy"));
    await createProjectionEvents(undefined, run)("memory");
    await jest.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("sends only the context id and job type and isolates queue failures from ingestion", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
    const add = jest.fn().mockRejectedValue(new Error("unavailable"));
    const local = jest.fn();
    const changed = createProjectionEvents({ add }, local);
    await expect(changed("handbook")).resolves.toBeUndefined();
    expect(add).toHaveBeenCalledWith(
      "project-context",
      { type: "projections", context: "handbook" },
      expect.objectContaining({
        delay: 5000,
        deduplication: { id: "handbook", ttl: 5000, extend: true, replace: true },
      }),
    );
    expect(local).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});
