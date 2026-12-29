// No install or CDN. Use stdin for new files, or pass the path of a source HTML file.
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { gunzipSync } = require("node:zlib");

const asset = name => readFileSync(join(__dirname, "..", "assets", name));
const source = readFileSync(process.argv[2] || 0, "utf8");
const marker = "<!-- imp-ui -->";
if (source.split(marker).length !== 2) {
  throw new Error("Put exactly one <!-- imp-ui --> inside <head> before the app styles.");
}
const css = gunzipSync(asset("daisyui.css.gz")).toString("utf8");
const kit = [
  "<!-- imp-ui:start -->",
  "<style>", css, asset("ui.css"), "</style>",
  "<script>", asset("ui.js"), "</script>",
  "<!-- imp-ui:end -->",
].join("\n");
process.stdout.write(source.replace(marker, () => kit));
