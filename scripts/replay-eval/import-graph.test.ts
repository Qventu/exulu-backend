/**
 * The replay scripts run on a laptop whose backend .env points at a customer's production
 * database. Loading the backend's module graph would open that connection (postgres client, app
 * singleton, queues) before the eval does anything, so the eval modules must only reach pure
 * modules. This walks the runtime imports statically from the source files (relative and
 * @SRC/@EE/@EXULU_TYPES alias imports; `import type` is erased at runtime and not followed) and
 * fails with the import chain that reaches a forbidden module.
 */
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(__dirname, "../..");
const ALIASES: Record<string, string> = { "@SRC/": "src/", "@EE/": "ee/", "@EXULU_TYPES/": "types/" };
const EXTENSIONS = ["", ".ts", ".tsx", ".js", "/index.ts", "/index.js"];

/** Comments can show import examples; they are not imports. */
const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

/** Runtime module specifiers of one source file. */
export const runtimeSpecifiers = (raw: string): string[] => {
  const source = withoutComments(raw);
  const specs: string[] = [];
  const statement = /\b(import|export)\s+(type\s+)?(?:[\w$*{},\s]+?\s+from\s+)?["']([^"']+)["']/g;
  for (const m of source.matchAll(statement)) {
    if (m[2]) continue; // `import type` / `export type`
    specs.push(m[3]!);
  }
  for (const m of source.matchAll(/\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g)) specs.push(m[1]!);
  return specs;
};

type Resolved = { kind: "file"; file: string } | { kind: "package"; name: string };

const resolveSpecifier = (spec: string, fromFile: string): Resolved => {
  let base: string | undefined;
  if (spec.startsWith(".")) base = path.resolve(path.dirname(fromFile), spec);
  for (const [alias, dir] of Object.entries(ALIASES)) {
    if (spec.startsWith(alias)) base = path.join(REPO, dir, spec.slice(alias.length));
  }
  if (base === undefined) {
    const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!;
    return { kind: "package", name: name.replace(/^node:/, "") };
  }
  for (const ext of EXTENSIONS) {
    const candidate = base + ext;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return { kind: "file", file: candidate };
  }
  throw new Error(`cannot resolve "${spec}" from ${path.relative(REPO, fromFile)}`);
};

/** Every module reachable from `entry`, each with the import chain that first reached it. */
export const reachable = (entry: string): Map<string, string[]> => {
  const seen = new Map<string, string[]>();
  const queue: Array<{ file: string; chain: string[] }> = [{ file: entry, chain: [path.relative(REPO, entry)] }];
  while (queue.length > 0) {
    const { file, chain } = queue.shift()!;
    for (const spec of runtimeSpecifiers(fs.readFileSync(file, "utf8"))) {
      const resolved = resolveSpecifier(spec, file);
      const key = resolved.kind === "file" ? path.relative(REPO, resolved.file) : `package:${resolved.name}`;
      if (seen.has(key)) continue;
      seen.set(key, [...chain, key]);
      if (resolved.kind === "file") queue.push({ file: resolved.file, chain: [...chain, key] });
    }
  }
  return seen;
};

const BACKEND_FORBIDDEN = [
  (key: string) => key.startsWith("src/postgres/"),
  (key: string) => key.startsWith("src/redis/"),
  (key: string) => key.startsWith("src/exulu/app/") || key === "src/exulu/app.ts",
  (key: string) => key === "src/exulu/context.ts",
  (key: string) => key.startsWith("ee/queues/") || key === "ee/queues.ts",
  (key: string) => key.startsWith("ee/workers/") || key === "ee/workers.ts",
  (key: string) => key === "package:dotenv",
];

const DB_SCRIPT_FORBIDDEN = [
  (key: string) => key.startsWith("src/postgres/client"),
  (key: string) => key === "package:dotenv",
];

const violations = (entry: string, rules: Array<(key: string) => boolean>): string[] =>
  [...reachable(path.join(__dirname, entry)).entries()]
    .filter(([key]) => rules.some((rule) => rule(key)))
    .map(([, chain]) => chain.join(" -> "));

describe("replay-eval import graph", () => {
  test.each(["arms.ts", "fixture.ts", "run-loop.ts", "rejudge-loop.ts", "judge.ts", "checks.ts", "report.ts", "budget.ts"])(
    "%s reaches no database, queue, app or dotenv module",
    (entry) => {
      expect(violations(entry, BACKEND_FORBIDDEN)).toEqual([]);
    },
  );

  test.each(["extract-fixtures.ts", "guard.ts"])("%s reaches neither the backend postgres client nor dotenv", (entry) => {
    expect(violations(entry, DB_SCRIPT_FORBIDDEN)).toEqual([]);
  });

  test("the walker sees through relative, alias, mixed and multi-line imports, and skips import type", () => {
    const specs = runtimeSpecifiers(
      [
        'import type { A } from "./types-only";',
        'import { b, type C } from "../mixed";',
        "import {\n  d,\n  e as f,\n} from '@SRC/multi/line';",
        'import "./side-effect";',
        'export { g } from "@EE/reexport";',
        'export type { H } from "./type-reexport";',
        'const lazy = await import("dotenv");',
        "// import { x } from './commented-out';",
        "/* import { y } from './block-comment'; */",
      ].join("\n"),
    );
    expect(specs).toEqual(["../mixed", "@SRC/multi/line", "./side-effect", "@EE/reexport", "dotenv"]);
  });

  test("the walker finds a forbidden module behind a chain of imports", () => {
    // The production chat path reaches the postgres client; the walker must notice.
    const chains = violations("../../src/exulu/generate-stream.ts", BACKEND_FORBIDDEN);
    expect(chains.some((chain) => chain.includes("src/postgres/client"))).toBe(true);
  });
});
