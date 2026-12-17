/**
 * Wiring gate for actions that change data in another system (skill request actions).
 * Who may let such an action run is decided by the CALLER of generateStream /
 * processUiMessagesFlow, and a caller that passes nothing gets "refuse". These call
 * sites sit in files that pull in the whole platform, so, as in
 * work-status-wiring.test.ts, they are asserted against the source text; the
 * decision functions themselves are unit-tested in skill-actions/tool.test.ts and
 * the resulting behaviour per mode in convert-exulu-tools-to-ai-sdk-tools.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
    expect(direct[0]).toMatch(/changingActions:\s*workflow\.auto_approve_tools === true \? "auto" : "refuse"/);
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
});
