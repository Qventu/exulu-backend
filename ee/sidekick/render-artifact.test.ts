import { openArtifactBrowser } from "./render-artifact";

const original = process.env;
const browsers = () => ({
  chromium: { launch: jest.fn(), connect: jest.fn() },
  firefox: { launch: jest.fn(), connect: jest.fn() },
});
beforeEach(() => {
  process.env = { ...original };
  delete process.env.EXULU_ARTIFACT_BROWSER;
  delete process.env.EXULU_ARTIFACT_BROWSER_WS_ENDPOINT;
  delete process.env.EXULU_ARTIFACT_CHROMIUM;
});
afterEach(() => {
  process.env = original;
});

it("prefers sandboxed Chromium and falls back to local Firefox when it cannot launch", async () => {
  const engines = browsers();
  engines.chromium.launch.mockRejectedValue(new Error("Absent"));
  engines.firefox.launch.mockResolvedValue("Firefox");
  expect(await openArtifactBrowser(engines as never)).toBe("Firefox");
  expect(engines.chromium.launch).toHaveBeenCalledWith(
    expect.objectContaining({ chromiumSandbox: true, env: {} }),
  );
  expect(engines.firefox.launch).toHaveBeenCalledWith(
    expect.objectContaining({
      env: {},
      firefoxUserPrefs: expect.objectContaining({ "media.peerconnection.enabled": false }),
    }),
  );
  expect(engines.firefox.connect).not.toHaveBeenCalled();
});

it("honors explicit browser selection without silently changing engines", async () => {
  const engines = browsers();
  process.env.EXULU_ARTIFACT_BROWSER = "firefox";
  await openArtifactBrowser(engines as never);
  expect(engines.chromium.launch).not.toHaveBeenCalled();
  process.env.EXULU_ARTIFACT_BROWSER = "chromium";
  process.env.EXULU_ARTIFACT_CHROMIUM = "/opt/chrome";
  engines.chromium.launch.mockRejectedValue(new Error("Absent"));
  await expect(openArtifactBrowser(engines as never)).rejects.toThrow("Absent");
  expect(engines.chromium.launch).toHaveBeenCalledWith(
    expect.objectContaining({ executablePath: "/opt/chrome" }),
  );
  expect(engines.firefox.launch).toHaveBeenCalledTimes(1);
});

it.each(["wss://isolated.invalid/browser", "ws://127.0.0.1:3000/browser"])(
  "uses only the private service when configured (%s)",
  async (endpoint) => {
    const engines = browsers();
    process.env.EXULU_ARTIFACT_BROWSER = "firefox";
    process.env.EXULU_ARTIFACT_BROWSER_WS_ENDPOINT = endpoint;
    engines.firefox.connect.mockRejectedValue(new Error("Unavailable"));
    await expect(openArtifactBrowser(engines as never)).rejects.toThrow("Unavailable");
    expect(engines.firefox.connect).toHaveBeenCalledWith(endpoint, { timeout: 15000 });
    expect(engines.firefox.launch).not.toHaveBeenCalled();
    expect(engines.chromium.launch).not.toHaveBeenCalled();
  },
);

it.each(["ws://remote.invalid/browser", "https://remote.invalid", "file:///tmp/browser"])(
  "rejects an insecure or non-Playwright endpoint (%s)",
  async (endpoint) => {
    const engines = browsers();
    process.env.EXULU_ARTIFACT_BROWSER_WS_ENDPOINT = endpoint;
    await expect(openArtifactBrowser(engines as never)).rejects.toThrow();
    expect(engines.chromium.connect).not.toHaveBeenCalled();
    expect(engines.chromium.launch).not.toHaveBeenCalled();
  },
);
