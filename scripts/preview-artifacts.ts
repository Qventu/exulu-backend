// Exercise the exact builder and capture path used in IMP without an instance or live data.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { renderArtifact, screenshotInput } from "../ee/sidekick/render-artifact";

const kit = resolve("src/skills/bundled/imp-artifact-apps");
const out = mkdtempSync(join(tmpdir(), "imp-artifact-examples-"));
console.log("Examples in", out);

function build(name: string, input: string) {
  const html = execFileSync(process.execPath, [join(kit, "scripts/build-ui.cjs")], {
    input,
    encoding: "utf8",
  });
  assert(html.includes("daisyUI") && html.includes("window.ImpUI"));
  assert(!/<script[^>]+(?:src=|type=["']module)|<link[^>]+stylesheet/i.test(html));
  writeFileSync(join(out, name + ".html"), html);
  return html;
}

async function check(name: string, html: string, options: Record<string, unknown> = {}) {
  const shot = await renderArtifact(
    html,
    screenshotInput.parse({ filename: name + ".html", ...options }),
  );
  assert(shot.image, name + " " + shot.result);
  assert(
    shot.thumbnail?.startsWith("data:image/jpeg;base64,/9j/") && shot.thumbnail.length <= 32768,
  );
  if (process.env.EXULU_ARTIFACT_BROWSER && process.env.EXULU_ARTIFACT_BROWSER !== "auto")
    assert.equal(shot.browser, process.env.EXULU_ARTIFACT_BROWSER);
  assert.match(shot.result, /, 0 script errors/);
  writeFileSync(join(out, name + ".jpg"), shot.image);
  writeFileSync(
    join(out, name + "-thumbnail.jpg"),
    Buffer.from(shot.thumbnail.split(",")[1]!, "base64"),
  );
  console.log(name, shot.browser, shot.result);
}

const mobile = { width: 390, height: 844 };
const click = (selector: string) => ({ action: "click", selector });
const visible = (selector: string) => ({ action: "waitFor", selector });
const fill = (selector: string, value: string) => ({ action: "fill", selector, value });

for (const name of ["invoices", "walk", "print"]) {
  const html = build(name, readFileSync(join(kit, "examples", name + ".html"), "utf8"));
  await check(name, html, { width: 1120, height: 800 });
  if (name === "invoices") {
    const open = [
      fill("#search", "Harbour"),
      click("#list button"),
      click("#approve"),
      visible("dialog [value=cancel]:focus"),
    ];
    await check("confirm", html, { ...mobile, steps: open });
    await check("cancel", html, {
      steps: [
        ...open,
        { action: "press", selector: "[value=cancel]", value: "Escape" },
        visible("#approve:focus"),
      ],
    });
    await check("approved", html, {
      ...mobile,
      steps: [...open, click("[value=proceed]"), visible("#status:not(:empty)")],
    });
    await check("no-results", html, {
      ...mobile,
      width: 320,
      steps: [fill("#search", "xyz"), visible("#clear")],
    });
  } else if (name === "walk") {
    await check("quarry", html, {
      ...mobile,
      steps: [
        click("nav button:nth-child(2)"),
        visible("nav button:nth-child(2)[aria-pressed=true]"),
      ],
    });
  } else {
    await check("invalid", html, {
      ...mobile,
      steps: [fill("#quantity", "1"), visible("[aria-invalid=true]")],
    });
    await check("quote", html, {
      ...mobile,
      width: 320,
      steps: [
        click("input[value=A2]"),
        { action: "select", selector: "#stock", value: "14" },
        fill("#quantity", "250"),
        visible("#quantity[aria-invalid=false]"),
      ],
    });
  }
}

const connected = build(
  "connected",
  readFileSync(join(kit, "templates/app.html"), "utf8").replace(
    "var DEMO_CONTEXT = null",
    'var DEMO_CONTEXT = "orders"',
  ),
);
const record = { id: "1", name: "Sample order", createdAt: "2026-12-01" };
const success = JSON.stringify({
  data: { orders_itemsPagination: { pageInfo: { itemCount: 1 }, items: [record] } },
});
await check("retry", connected, {
  ...mobile,
  sampleResponses: ['{"errors":[{"message":"Try again"}]}', success],
  steps: [click("#main button"), visible("tbody td:first-child")],
});
await check("signed-out", connected, {
  ...mobile,
  sampleResponses: [],
  steps: [visible("#main [role=alert]")],
});
