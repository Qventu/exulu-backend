import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearImageStash, imageAttachmentGuard } from "@SRC/exulu/tool-image-attachments";
import { findLiteLLMModel } from "@SRC/exulu/litellm/catalog";
import { SCREENSHOT_TOOL_NAME, artifactUiPrompt } from "@SRC/skills/artifact-ui";
import { createArtifactScreenshotTool } from "./artifact-screenshot-tool";
import { renderArtifact, screenshotInput } from "./render-artifact";

jest.mock("@SRC/exulu/litellm/catalog", () => ({ findLiteLLMModel: jest.fn() }));
jest.mock("./render-artifact", () => ({
  ...jest.requireActual("./render-artifact"),
  renderArtifact: jest.fn(),
}));

let dir: string;
const shot = renderArtifact as jest.Mock;
const execute = (args = {}) =>
  (createArtifactScreenshotTool(dir).tool.execute as any)(
    { sessionID: "s1", model: "vision", filename: "report.html", ...args },
    { toolCallId: "c1" },
  );
beforeEach(async () => {
  jest.clearAllMocks();
  dir = await mkdtemp(join(tmpdir(), "sidekick-preview-"));
  await writeFile(join(dir, "report.html"), "<h1>Review</h1>");
});
afterEach(async () => {
  clearImageStash();
  await rm(dir, { recursive: true, force: true });
});

it("only recommends tools the current agent has, and respects design overrides", () => {
  const files = { readFile: {}, writeFile: {}, bash: {} };
  expect(artifactUiPrompt({})).toBeUndefined();
  expect(artifactUiPrompt({ readFile: {} })).toBeUndefined();
  expect(artifactUiPrompt(files)).toContain("explicit user or project choices");
  expect(artifactUiPrompt(files)).not.toContain(SCREENSHOT_TOOL_NAME);
  expect(artifactUiPrompt({ ...files, [SCREENSHOT_TOOL_NAME]: {} })).toContain(
    SCREENSHOT_TOOL_NAME,
  );
});

it("returns a chat thumbnail and attaches the full image only to the same session and tool", async () => {
  const image = Buffer.from("preview bytes");
  const preview = {
    thumbnail: "data:image/jpeg;base64,/9j/AAAA",
    width: 390,
    height: 800,
    browser: "firefox",
  };
  shot.mockResolvedValueOnce({ image, result: "Preview.", ...preview });
  const steps = [{ action: "click", selector: "#open" }];
  const output = await execute({ steps, width: 390 });
  expect(shot).toHaveBeenCalledWith("<h1>Review</h1>", {
    filename: "report.html",
    steps,
    width: 390,
  });
  expect(output).toMatchObject({ attached: true, ...preview });
  expect(JSON.stringify(output)).not.toContain(image.toString("base64"));
  const inject = (session: string, name: string) =>
    imageAttachmentGuard(session)({
      messages: [
        {
          role: "tool",
          content: [{ type: "tool-result", toolName: name, toolCallId: "c1", output }],
        },
      ] as any,
      stepNumber: 1,
    });
  expect(await inject("s2", SCREENSHOT_TOOL_NAME)).toBeUndefined();
  expect(await inject("s1", "view_document_page")).toBeUndefined();
  const result = (await inject("s1", SCREENSHOT_TOOL_NAME)) as any;
  expect(result.messages[1].content[1]).toEqual({
    type: "image",
    image: image.toString("base64"),
    mediaType: "image/jpeg",
  });
});

it("refuses paths, URLs, links, oversize files and invalid controls before rendering", async () => {
  await symlink(join(dir, "report.html"), join(dir, "link.html"));
  await writeFile(join(dir, "huge.html"), Buffer.alloc(8 * 1024 * 1024 + 1));
  for (const filename of [
    "../report.html",
    "file:///test.html",
    "https://example.org/a.html",
    "skills/app.html",
    "a\\b.html",
    "a.pdf",
    "link.html",
    "huge.html",
  ]) {
    expect((await execute({ filename })).attached).toBeUndefined();
  }
  for (const args of [
    { width: 2000 },
    { height: 0 },
    { steps: Array(17).fill({ action: "click", selector: "#a" }) },
    { steps: [{ action: "evaluate", selector: "body" }] },
    { settleMs: 2001 },
    { sampleResponses: ["a".repeat(4097)] },
  ])
    expect(screenshotInput.safeParse({ filename: "a.html", ...args }).success).toBe(false);
  expect(shot).not.toHaveBeenCalled();
});

it("explains unsupported models, render failures and image size limits without claiming review", async () => {
  (findLiteLLMModel as jest.Mock).mockResolvedValueOnce({ supports_vision: false });
  expect((await execute()).result).toContain("supports images");
  expect(shot).not.toHaveBeenCalled();
  shot.mockResolvedValueOnce({ result: "Preview timed out" });
  expect(await execute()).toEqual({ result: "Preview timed out" });
  shot.mockResolvedValueOnce({ image: Buffer.alloc(3_750_001) });
  expect((await execute()).result).toContain("smaller viewport");
});
