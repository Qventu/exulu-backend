import type { Browser, Page } from "playwright-core";
import { z } from "zod";

export const screenshotInput = z.object({
  filename: z
    .string()
    .max(200)
    .regex(/^[^/\\:\r\n]+\.html?$/i)
    .refine((name) => !name.includes("\0"))
    .describe("HTML filename at the session root, no directories or URLs."),
  width: z.number().int().min(320).max(1600).optional(),
  height: z.number().int().min(320).max(1200).optional(),
  steps: z
    .array(
      z.object({
        action: z.enum(["click", "fill", "select", "press", "hover", "scroll", "waitFor"]),
        selector: z
          .string()
          .trim()
          .min(1)
          .max(180)
          .regex(/^(?!.*>>)[^\r\n]+$/)
          .describe("CSS selector for one element in the artifact."),
        value: z
          .string()
          .max(400)
          .optional()
          .describe("Text to fill, option value to select or a key to press."),
      }),
    )
    .max(16)
    .optional(),
  settleMs: z
    .number()
    .int()
    .min(0)
    .max(2000)
    .optional()
    .describe("Additional delay after the last step for asynchronous UI."),
  sampleResponses: z
    .array(z.string().max(4096))
    .max(8)
    .optional()
    .describe(
      "For connected apps only. Simulate a viewer and return these synthetic GraphQL JSON response bodies in order. Never use real credentials. Use [] for a signed-out viewer.",
    ),
});

type ScreenshotRequest = z.infer<typeof screenshotInput>;
let active = 0;

// Configuration is operator-only. Never accept a browser address or binary
// from the tool call. A configured remote service is the only allowed target.
export async function openArtifactBrowser(
  engines: Pick<typeof import("playwright-core"), "chromium" | "firefox">,
) {
  const choice = process.env.EXULU_ARTIFACT_BROWSER || "auto";
  if (!["auto", "chromium", "firefox"].includes(choice)) throw new Error("Invalid browser");
  const endpoint = process.env.EXULU_ARTIFACT_BROWSER_WS_ENDPOINT;
  const timeout = 15000;
  if (endpoint) {
    const url = new URL(endpoint);
    const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (url.protocol !== "wss:" && !(local && url.protocol === "ws:")) {
      throw new Error("Insecure browser service");
    }
    return engines[choice === "firefox" ? "firefox" : "chromium"].connect(endpoint, { timeout });
  }
  if (choice !== "firefox") {
    try {
      return await engines.chromium.launch({
        headless: true,
        chromiumSandbox: true,
        executablePath: process.env.EXULU_ARTIFACT_CHROMIUM || undefined,
        timeout,
        env: {},
        args: [
          "--host-resolver-rules=MAP * ~NOTFOUND",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        ],
      });
    } catch (error) {
      if (choice !== "auto") throw error;
    }
  }
  return engines.firefox.launch({
    headless: true,
    timeout,
    env: {},
    firefoxUserPrefs: {
      "media.peerconnection.enabled": false,
      "network.dns.disablePrefetch": true,
      "network.prefetch-next": false,
      "network.http.speculative-parallel-limit": 0,
    },
  });
}

// Downsample the exact captured pixels in the trusted parent, outside the
// artifact's opaque origin. Cap the entire data URL saved to chat at 32 KiB.
async function thumbnailForChat(page: Page, jpeg: Buffer) {
  return page.evaluate(
    async (data) => {
      // The backend TS project has no DOM lib. This runs inside the browser.
      const { Image, document } = globalThis as any;
      const image = new Image();
      image.src = data;
      await image.decode();
      const canvas = document.createElement("canvas");
      for (const edge of [512, 360, 240, 160]) {
        const ratio = Math.min(1, edge / Math.max(image.width, image.height));
        canvas.width = Math.round(image.width * ratio);
        canvas.height = Math.round(image.height * ratio);
        canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
        const url: string = canvas.toDataURL("image/jpeg", 0.8);
        if (url.startsWith("data:image/jpeg;base64,") && url.length <= 32768) return url;
      }
      return undefined;
    },
    "data:image/jpeg;base64," + jpeg.toString("base64"),
  );
}

// The browser receives strings only. No file:// access, grant, persistent
// profile, external URL, network downloads or caller-supplied browser code.
async function capture(browser: Browser, html: string, input: ScreenshotRequest) {
  const { width = 1200, height = 800, steps = [], settleMs = 100 } = input;
  const context = await browser.newContext({
    viewport: { width, height },
    offline: true,
    serviceWorkers: "block",
    acceptDownloads: false,
    reducedMotion: "reduce",
  });
  context.setDefaultTimeout(2500);
  const responses = input.sampleResponses?.slice();
  const simulate = !!responses?.length;
  await context.route("**/*", (route) => route.abort());
  const page = await context.newPage();
  // Firefox rejects offline requests before Playwright can fulfill a route.
  // Answer the kit's fetch in the child before it reaches the network stack.
  // Playwright passes the fixture as data, outside the artifact HTML.
  if (responses?.length) {
    await page.addInitScript((fixtures) => {
      const child = globalThis as unknown as {
        location: { href: string };
        fetch: (...args: ConstructorParameters<typeof Request>) => Promise<Response>;
      };
      if (child.location.href !== "about:srcdoc") return;
      const original = child.fetch;
      child.fetch = async (input, init) => {
        const request = new Request(input, init);
        if (request.method !== "POST" || request.url !== "https://preview.invalid/graphql")
          return original(request);
        return new Response(
          fixtures.shift() ?? '{"errors":[{"message":"No sample response remaining"}]}',
          {
            headers: { "content-type": "application/json" },
          },
        );
      };
    }, responses);
  }
  let errors = 0;
  page.on("pageerror", () => {
    errors++;
  });
  // srcdoc inherits this restrictive policy. Never interpolate artifact text
  // into the parent, including via an HTML attribute or script string.
  await page.setContent(`<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-src 'self'; base-uri 'none'; form-action 'none'; connect-src 'none'">
    <style>body{margin:0}iframe{display:block;width:100vw;height:100vh;border:0}</style>
    <iframe sandbox="allow-scripts allow-forms"></iframe>
    ${
      responses
        ? `<script>
      function answer(event) {
        const child = document.querySelector("iframe").contentWindow;
        if (event.source !== child || event.data?.type !== "exulu:identity:request") return;
        removeEventListener("message", answer);
        const channel = new MessageChannel();
        child.postMessage({type:"exulu:identity:channel",v:1}, "*", [channel.port2]);
        const reply = () => channel.port1.postMessage(${simulate}
          ? {type:"exulu:identity:grant",v:1,token:"sample",backendOrigin:"https://preview.invalid",user:{name:"Sample viewer",email:null}}
          : {type:"exulu:identity:denied",v:1,reason:"Signed out"});
        channel.port1.onmessage = e => { if(e.data?.type === "exulu:identity:refresh") reply(); };
        reply();
      }
      addEventListener("message", answer);
    </script>`
        : ""
    }`);
  // The backend TS project intentionally doesn't include the DOM lib.
  await page.locator("iframe").evaluate(
    (frame: { srcdoc: string; onload: () => void }, source: string) =>
      new Promise<void>((resolve) => {
        frame.onload = () => resolve();
        frame.srcdoc = source;
      }),
    html,
  );
  const frame = page.frameLocator("iframe");
  for (const [index, step] of steps.entries()) {
    const target = frame.locator("css=" + step.selector);
    try {
      switch (step.action) {
        case "click":
          await target.click();
          break;
        case "fill":
          await target.fill(step.value ?? "");
          break;
        case "select":
          await target.selectOption(step.value ?? "");
          break;
        case "hover":
          await target.hover();
          break;
        case "scroll":
          await target.scrollIntoViewIfNeeded();
          break;
        case "waitFor":
          await target.waitFor({ state: "visible" });
          break;
        case "press":
          if (
            !/^(Enter|Escape|Space|Tab|Shift\+Tab|Arrow(Up|Down|Left|Right)|Home|End|Backspace|PageUp|PageDown)$/.test(
              step.value ?? "",
            )
          ) {
            throw new Error("Unsupported key");
          }
          await target.press(step.value!);
          break;
      }
    } catch {
      return {
        result: `Preview stopped at step ${index + 1} (${step.action}). Check the selector, visibility and value. Use navigation keys, Enter, Escape or Space for press.`,
      };
    }
  }
  await page.waitForTimeout(settleMs);
  const image = await page.screenshot({ type: "jpeg", quality: 87, animations: "disabled" });
  const thumbnail = await thumbnailForChat(page, image).catch(() => undefined);
  const state = simulate ? "Simulated viewer and sample responses." : "No viewer identity.";
  return {
    image,
    thumbnail,
    width,
    height,
    browser: browser.browserType().name(),
    result: `Offline preview, ${width} × ${height}, ${steps.length} steps, ${errors} script errors. ${state}`,
  };
}

export async function renderArtifact(html: string, input: ScreenshotRequest) {
  if (active >= 2) return { result: "Preview is busy. Retry one capture at a time." };
  active++;
  let browser: Browser | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    browser = await openArtifactBrowser(await import("playwright-core"));
    return await Promise.race([
      capture(browser, html, input),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Preview time limit")), 12000);
      }),
    ]);
  } catch {
    // Playwright errors can include internal paths, browser logs and page text.
    return {
      result: browser
        ? "Preview timed out or the page failed to render. Check the HTML and simplify the steps."
        : "Visual review unavailable. Check Playwright Firefox, sandboxed Chromium or the configured browser service.",
    };
  } finally {
    clearTimeout(timer);
    await browser?.close().catch(() => {});
    active--;
  }
}
