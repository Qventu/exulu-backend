import { recallClient, fetch_with_retry, buildCreateBotPayload } from "./client";
import { RECALL_RECORDING_RETENTION_DEFAULT_HOURS } from "./env";

type FakeHeaders = Record<string, string>;
const res = (status: number, headers: FakeHeaders = {}) =>
  ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  }) as unknown as Response;

describe("fetch_with_retry", () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("returns a 2xx response immediately without retrying", async () => {
    const fetchMock = jest.fn().mockResolvedValue(res(200));
    global.fetch = fetchMock as unknown as typeof fetch;
    const r = await fetch_with_retry({ url: "https://x", options: {} });
    expect(r.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a non-retryable 4xx", async () => {
    const fetchMock = jest.fn().mockResolvedValue(res(400));
    global.fetch = fetchMock as unknown as typeof fetch;
    const r = await fetch_with_retry({ url: "https://x", options: {} });
    expect(r.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries on 429 honoring Retry-After, then returns success", async () => {
    jest.useFakeTimers();
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(res(429, { "retry-after": "1" }))
      .mockResolvedValueOnce(res(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    const p = fetch_with_retry({ url: "https://x", options: {} });
    // 1s Retry-After + up to 5s jitter.
    await jest.advanceTimersByTimeAsync(11_000);
    const r = await p;

    expect(r.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries on 503 and 507", async () => {
    jest.useFakeTimers();
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(res(503))
      .mockResolvedValueOnce(res(507))
      .mockResolvedValueOnce(res(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    const p = fetch_with_retry({ url: "https://x", options: {} });
    await jest.advanceTimersByTimeAsync(20_000); // 503 → ~10s
    await jest.advanceTimersByTimeAsync(40_000); // 507 → ~30s
    const r = await p;

    expect(r.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("throws after exhausting max attempts", async () => {
    jest.useFakeTimers();
    const fetchMock = jest.fn().mockResolvedValue(res(503));
    global.fetch = fetchMock as unknown as typeof fetch;

    const p = fetch_with_retry({ url: "https://x", options: {}, max_attempts: 3 });
    const assertion = expect(p).rejects.toThrow(/Max attempts/);
    // Advance through the 503 backoffs between attempts.
    await jest.advanceTimersByTimeAsync(100_000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("passes a per-attempt abort signal when timeout_ms is set", async () => {
    const fetchMock = jest.fn().mockResolvedValue(res(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await fetch_with_retry({ url: "https://x", options: {}, timeout_ms: 5000 });

    const options = fetchMock.mock.calls[0][1];
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("creates a fresh timeout signal for every attempt, not one shared across retries", async () => {
    jest.useFakeTimers();
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(res(503))
      .mockResolvedValueOnce(res(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    const p = fetch_with_retry({
      url: "https://x",
      options: {},
      timeout_ms: 5000,
    });
    await jest.advanceTimersByTimeAsync(20_000);
    await p;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = fetchMock.mock.calls[0][1].signal;
    const second = fetchMock.mock.calls[1][1].signal;
    expect(first).toBeInstanceOf(AbortSignal);
    expect(second).toBeInstanceOf(AbortSignal);
    // A signal created before attempt 1 would already be ticking during the
    // backoff wait; every attempt must get its own fresh budget.
    expect(second).not.toBe(first);
  });

  it("retries a transient fetch rejection when the caller opts in (idempotent GETs)", async () => {
    jest.useFakeTimers();
    const fetchMock = jest
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(res(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    const p = fetch_with_retry({
      url: "https://x",
      options: {},
      retry_on_reject: true,
    });
    await jest.advanceTimersByTimeAsync(15_000);
    const r = await p;

    expect(r.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rethrows the last error when every opted-in attempt rejects", async () => {
    jest.useFakeTimers();
    const fetchMock = jest.fn().mockRejectedValue(new TypeError("fetch failed"));
    global.fetch = fetchMock as unknown as typeof fetch;

    const p = fetch_with_retry({
      url: "https://x",
      options: {},
      max_attempts: 3,
      retry_on_reject: true,
    });
    const assertion = expect(p).rejects.toThrow("fetch failed");
    await jest.advanceTimersByTimeAsync(100_000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("propagates a rejection immediately by default — a timed-out POST may have been processed and must not be re-sent", async () => {
    const fetchMock = jest
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(res(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      fetch_with_retry({ url: "https://x", options: { method: "POST" } }),
    ).rejects.toThrow("fetch failed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("buildCreateBotPayload", () => {
  const base = {
    meeting_url: "https://meet.google.com/abc-defg-hij",
    join_at: "2026-08-27T10:00:00.000Z",
  };

  it("requests a mixed mp4 explicitly rather than relying on server defaults", () => {
    const payload = buildCreateBotPayload(base) as any;
    expect(payload.recording_config.video_mixed_mp4).toEqual({});
    expect(payload.recording_config.video_mixed_layout).toBe("speaker_view");
  });

  it("keeps participant events and meeting metadata that the defaults provided", () => {
    const payload = buildCreateBotPayload(base) as any;
    expect(payload.recording_config.participant_events).toEqual({});
    expect(payload.recording_config.meeting_metadata).toEqual({});
  });

  it("sets a 90 day timed retention by default", () => {
    const payload = buildCreateBotPayload(base) as any;
    expect(RECALL_RECORDING_RETENTION_DEFAULT_HOURS).toBe(2160);
    expect(payload.recording_config.retention).toEqual({
      type: "timed",
      hours: 2160,
    });
  });

  it("honors a configured RECALL_RECORDING_RETENTION_HOURS override", () => {
    const original = process.env.RECALL_RECORDING_RETENTION_HOURS;
    process.env.RECALL_RECORDING_RETENTION_HOURS = "1";
    try {
      const payload = buildCreateBotPayload(base) as any;
      expect(payload.recording_config.retention).toEqual({
        type: "timed",
        hours: 1,
      });
    } finally {
      process.env.RECALL_RECORDING_RETENTION_HOURS = original;
    }
  });

  it("honors a resolved retentionHours over the env var, once a caller has one", () => {
    const original = process.env.RECALL_RECORDING_RETENTION_HOURS;
    process.env.RECALL_RECORDING_RETENTION_HOURS = "1";
    try {
      const payload = buildCreateBotPayload({ ...base, retentionHours: 720 }) as any;
      expect(payload.recording_config.retention).toEqual({
        type: "timed",
        hours: 720,
      });
    } finally {
      process.env.RECALL_RECORDING_RETENTION_HOURS = original;
    }
  });

  it('sends { type: "forever" } when the resolved retention is the "forever" sentinel', () => {
    const payload = buildCreateBotPayload({ ...base, retentionHours: "forever" }) as any;
    expect(payload.recording_config.retention).toEqual({ type: "forever" });
  });

  it("passes meeting_url and join_at through unchanged", () => {
    const payload = buildCreateBotPayload(base) as any;
    expect(payload.meeting_url).toBe(base.meeting_url);
    expect(payload.join_at).toBe(base.join_at);
  });

  it("omits bot_name and chat when not requested", () => {
    const payload = buildCreateBotPayload(base) as any;
    expect(payload.bot_name).toBeUndefined();
    expect(payload.chat).toBeUndefined();
  });

  it("pins an on-join chat notice when requested", () => {
    const payload = buildCreateBotPayload({
      ...base,
      bot_name: "Company Notetaker",
      notifyChat: { message: "This meeting is being recorded." },
    }) as any;

    expect(payload.bot_name).toBe("Company Notetaker");
    expect(payload.chat.on_bot_join).toEqual({
      send_to: "everyone",
      message: "This meeting is being recorded.",
      pin: true,
    });
  });
});

describe("interactive meeting controls", () => {
  it("uses the same bot, accepts empty responses and never retries a failed leave", async () => {
    const env = process.env;
    const original = global.fetch;
    try {
      process.env = { ...env, BACKEND:"https://example.test", RECALL_REGION:"eu-central-1", RECALL_API_KEY:"fake", RECALL_WORKSPACE_VERIFICATION_SECRET:"fake" };
      const send = jest.fn()
        .mockResolvedValueOnce({ ...res(200), json:async () => ({id:"b"}) })
        .mockResolvedValueOnce(res(204))
        .mockResolvedValueOnce(res(200))
        .mockResolvedValueOnce(res(503));
      global.fetch = send;
      const edit = {meeting_url:"https://example.test/abc",join_at:"2027-01-19T10:00:00Z"};
      await recallClient.updateScheduledBot("b",edit);
      await recallClient.deleteScheduledBot("b");
      await recallClient.leaveCall("b");
      await expect(recallClient.leaveCall("b")).rejects.toThrow();
      expect(send.mock.calls.map(([url,options])=>[url.slice(url.indexOf("/bot/")),options.method])).toEqual([
        ["/bot/b/","PATCH"],["/bot/b/","DELETE"],["/bot/b/leave_call/","POST"],["/bot/b/leave_call/","POST"]
      ]);
      expect(JSON.parse(send.mock.calls[0]![1].body)).toEqual(edit);
    } finally {
      global.fetch = original;
      process.env = env;
    }
  });
});
