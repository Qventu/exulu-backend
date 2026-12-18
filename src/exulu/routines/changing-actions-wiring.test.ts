/**
 * Wiring gate for actions that change data in another system (skill request actions).
 * Who may let such an action run is decided by the CALLER of generateStream /
 * processUiMessagesFlow, and a caller that passes nothing gets "refuse". These call
 * sites sit in files that pull in the whole platform, so, as in
 * work-status-wiring.test.ts, they are asserted against the source text; the
 * decision functions themselves are unit-tested in skill-actions/tool.test.ts and
 * the resulting behaviour per mode in convert-exulu-tools-to-ai-sdk-tools.test.ts.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const read = (rel: string) => readFileSync(join(__dirname, "../../..", rel), "utf8");

/** The argument object of every `name({ … })` call, by brace matching. */
const callArgs = (source: string, name: string): string[] => {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(`${name}({`, from);
    if (at === -1) return out;
    let depth = 0;
    let i = at + name.length + 1;
    for (; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}" && --depth === 0) break;
    }
    out.push(source.slice(at, i + 1));
    from = i;
  }
};

/** The text inside the parentheses of every `name(` call, by paren matching. */
const parenArgs = (source: string, name: string): string[] => {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(`${name}(`, from);
    if (at === -1) return out;
    let depth = 0;
    let i = at + name.length;
    for (; i < source.length; i++) {
      if (source[i] === "(") depth++;
      else if (source[i] === ")" && --depth === 0) break;
    }
    out.push(source.slice(at + name.length + 1, i));
    from = i;
  }
};

/** Each `changingActions: <value>` in a call's argument object, the value ending at its line, or at the matching paren. */
const passedValues = (call: string): string[] => {
  const out: string[] = [];
  const re = /changingActions:/g;
  for (let m = re.exec(call); m; m = re.exec(call)) {
    let i = m.index;
    let depth = 0;
    for (; i < call.length; i++) {
      const c = call[i];
      if (c === "(" || c === "{") depth++;
      else if (c === ")" || c === "}") depth--;
      else if ((c === "\n" || c === ",") && depth === 0) break;
    }
    out.push(call.slice(m.index, i).trim());
  }
  return out;
};

const ROOT = join(__dirname, "../../..");
const sourceFiles = (dir: string): string[] =>
  readdirSync(join(ROOT, dir)).flatMap((name) => {
    const rel = join(dir, name);
    if (name === "node_modules" || name.startsWith(".")) return [];
    if (statSync(join(ROOT, rel)).isDirectory()) return sourceFiles(rel);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [rel] : [];
  });

describe("changing actions: which caller passes which mode", () => {
  const flowCalls = (file: string) => callArgs(read(file), "processUiMessagesFlow").filter((c) => /\binputMessages\b/.test(c));

  it("a queued routine run: 'auto' only by the routine's own setting, otherwise 'ask' (it has the waiting state)", () => {
    const queued = flowCalls("ee/workers.ts").filter((c) => /\broutine:/.test(c));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatch(
      /changingActions:\s*changingActionsForRoutine\(\{\s*autoApproveTools:\s*workflow\.auto_approve_tools === true,\s*canWaitForApproval:\s*true,?\s*\}\)/,
    );
  });

  it("a direct routine run: 'auto' only by the routine's own setting, otherwise 'refuse' (no worker resumes it)", () => {
    const direct = flowCalls("src/graphql/schemas/index.ts").filter((c) => /\broutine:/.test(c));
    expect(direct).toHaveLength(1);
    expect(direct[0]).toMatch(
      /changingActions:\s*changingActionsForRoutine\(\{\s*autoApproveTools:\s*workflow\.auto_approve_tools === true,\s*canWaitForApproval:\s*false,?\s*\}\)/,
    );
  });

  it("an eval run passes nothing, so it refuses", () => {
    const evalCalls = flowCalls("ee/workers.ts").filter((c) => !/\broutine:/.test(c));
    expect(evalCalls.length).toBeGreaterThan(0);
    for (const call of evalCalls) expect(call).not.toMatch(/changingActions/);
  });

  it("processUiMessagesFlow hands the mode to generateStream, 'refuse' when none was passed, and no longer derives it", () => {
    const source = read("ee/workers.ts");
    const streamCalls = callArgs(source, "await generateStream");
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0]).toMatch(/changingActions:\s*changingActions \?\? "refuse"/);
    expect(source).not.toMatch(/autoApproveTools:\s*!respectToolApprovals/);
  });

  it("the streaming chat route asks a signed-in person and refuses for guests; the non-stream API passes nothing", () => {
    const routes = read("src/exulu/routes.ts");
    const stream = callArgs(routes, "await generateStream");
    expect(stream).toHaveLength(1);
    expect(stream[0]).toMatch(/changingActions:\s*changingActionsForChat\(req, user\)/);
    for (const call of callArgs(routes, "await generateSync")) expect(call).not.toMatch(/changingActions/);
  });

  it("channels and agent-as-tool pass nothing, so they refuse", () => {
    for (const file of ["src/exulu/channels/agent-turn.ts", "src/exulu/agent-as-tool.ts"]) {
      const calls = callArgs(read(file), "generateSync");
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call).not.toMatch(/changingActions/);
    }
  });

  it("generateSync's converter call passes nothing in the changingActions slot (its last argument is sidekickContext)", () => {
    const source = read("src/exulu/generate-stream.ts");
    const syncStart = source.indexOf("export const generateSync");
    const streamStart = source.indexOf("export const generateStream");
    const syncCalls = parenArgs(source.slice(syncStart, streamStart), "await convertExuluToolsToAiSdkTools");
    expect(syncCalls).toHaveLength(1);
    const args = syncCalls[0]!.split(",").map((a) => a.replace(/\/\/.*$/gm, "").trim()).filter(Boolean);
    expect(args[args.length - 1]).toBe("sidekickContext");
  });

  it("generateStream hands the caller's value to the converter as it is, with no default of its own", () => {
    const source = read("src/exulu/generate-stream.ts");
    const stream = source.slice(source.indexOf("export const generateStream"));
    expect(stream).not.toMatch(/changingActions\s*=/);
    expect(stream).not.toMatch(/changingActions\s*\?\?/);
    const calls = parenArgs(stream, "await convertExuluToolsToAiSdkTools");
    expect(calls).toHaveLength(1);
    // canAnswerCards comes last (only the interactive chat route shows a Connect button); a comment may precede it.
    expect(calls[0]).toMatch(
      /sidekickContext,\s*changingActions,\s*turnRequestActions\.actions,\s*integrationReviews,\s*(?:\/\/[^\n]*\s*)*canAnswerCards === true,?\s*$/,
    );
  });

  it("nobody else chooses a mode: every generateStream / processUiMessagesFlow call that passes one is a known one", () => {
    const allowed: Record<string, RegExp[]> = {
      "src/exulu/routes.ts": [/^changingActions:\s*changingActionsForChat\(req, user\)$/],
      "ee/workers.ts": [
        /^changingActions:\s*changingActionsForRoutine\(\{\s*autoApproveTools:\s*workflow\.auto_approve_tools === true,\s*canWaitForApproval:\s*true,?\s*\}\)$/,
        /^changingActions:\s*changingActions \?\? "refuse"$/,
      ],
      "src/graphql/schemas/index.ts": [
        /^changingActions:\s*changingActionsForRoutine\(\{\s*autoApproveTools:\s*workflow\.auto_approve_tools === true,\s*canWaitForApproval:\s*false,?\s*\}\)$/,
      ],
    };
    const seen: string[] = [];
    for (const file of [...sourceFiles("src"), ...sourceFiles("ee")]) {
      const source = read(file);
      for (const name of ["generateStream", "processUiMessagesFlow", "generateSync"]) {
        for (const call of callArgs(source, name)) {
          for (const value of passedValues(call)) {
            const rel = relative(ROOT, join(ROOT, file));
            expect({ file: rel, value, allowed: !!allowed[rel]?.some((re) => re.test(value)) }).toEqual({
              file: rel,
              value,
              allowed: true,
            });
            seen.push(rel);
          }
        }
      }
    }
    expect(new Set(seen)).toEqual(new Set(Object.keys(allowed)));
  });
});
