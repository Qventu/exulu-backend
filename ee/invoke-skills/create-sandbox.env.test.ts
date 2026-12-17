const src: string = require("fs").readFileSync(
  require("path").join(__dirname, "create-sandbox.ts"),
  "utf8",
);

/**
 * Source-text guards, not behaviour tests: both exec paths inherit the full
 * parent environment if their `env` option is simply absent, and nothing in the
 * type system notices. Deleting `env: sandboxedExecEnv` from either call is a
 * silent, total regression of this branch, so each call site is asserted here.
 */

test("the bash tool's runner is given the constructed env and a closed stdin", () => {
  // This is the PRIMARY path — every command the bash tool runs goes through
  // it. A guard that only covered the other spawns would have let a deletion
  // here through unnoticed.
  const runner = src.slice(src.indexOf("const runWrapped = async"), src.indexOf("const shellQuote ="));
  const spawnCalls = [...runner.matchAll(/spawn\(\s*['"]\/bin\/bash['"][\s\S]{0,300}?\}\)/g)];
  expect(spawnCalls.length).toBe(1);
  expect(spawnCalls[0]![0]).toContain("env: sandboxedExecEnv");
  // An open stdin pipe made `grep x | …` wait forever (create-sandbox.bash-stdin.test.ts).
  expect(spawnCalls[0]![0]).toContain("stdio: ['ignore', 'pipe', 'pipe']");
  // The inherited-env exec path must not come back.
  expect(src).not.toMatch(/execAsync\(/);
});

test("the writeFile spawn is given an explicit env, never the inherited one", () => {
  // Guard against regression of the original leak-by-omission: the spawn
  // passed no `env` at all.
  const spawnCalls = [...src.matchAll(/spawn\(\s*['"]\/bin\/bash['"][\s\S]{0,200}?\)/g)];
  expect(spawnCalls.length).toBeGreaterThan(0);
  for (const call of spawnCalls) {
    // Either the session env itself, or the per-call merge built from it (runCommand).
    expect(call[0]).toMatch(/env: (sandboxedExecEnv|callEnv)\b/);
    if (call[0].includes("env: callEnv")) {
      expect(src).toContain("const callEnv = { ...sandboxedExecEnv");
    }
  }
  // runCommand's spawn is the security-relevant one: it must stay asserted here.
  expect(spawnCalls.some((c) => c[0].includes("env: callEnv"))).toBe(true);
});
