import { promises as fs } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { findContextItems, readContextItem } from "@SRC/templates/tools/context-read-tools";
import { deriveContextBudget } from "@SRC/exulu/context-budget";
import { guardToolOutput } from "@SRC/exulu/tool-output-offload";
import { truncateToolOutput } from "@SRC/utils/truncate-tool-output";
import { appendArtifactsBlock } from "../artifact-filter";
import {
  changingActionsForChat,
  changingActionsForRoutine,
  effectiveChangingActions,
  createFreshRequestSender,
  createRunSkillActionTool,
  deriveConnectedContextIds,
  RUN_SKILL_ACTION_TOOL_ID,
} from "./tool";
import { __clearRequestDeclarationCache, loadRequestActions, type LoadedRequestActions, type LoadedSkillActions } from "./load";
import type { RequestDefinition, SkillAction } from "./schema";
import { sendRequestAction } from "./request-sender";
import { fingerprintRequest } from "./request";
import { REQUEST_HOSTS_KEY } from "./approvals";

jest.mock("@SRC/uppy", () => ({ uploadFile: jest.fn(async () => "key") }));
jest.mock("@SRC/templates/tools/context-read-tools", () => ({
  readContextItem: jest.fn(),
  findContextItems: jest.fn(),
}));

const readMock = readContextItem as jest.Mock;
const findMock = findContextItems as jest.Mock;

// The read function's own not-found sentence (missing and unreadable are the same).
const NOT_FOUND = 'Item not found in "Pitches", or you do not have access to it.';
const ROWS = [{ id: "r1" }, { id: "r2" }, { id: "r3" }];

const action = (a: Partial<Extract<SkillAction, { kind: "run" }>>): SkillAction => ({
  kind: "run",
  description: "d",
  run: "true",
  timeoutSeconds: 60,
  inputs: {},
  ...a,
});

let root: string;
let sessionDir: string;
let seen: {
  command?: string;
  extraEnv?: Record<string, string>;
  timeoutMs?: number;
  files: Record<string, unknown>;
  mode?: number;
  runDir?: string;
};
let runResult: () => Promise<any>;
let tool: ReturnType<typeof createRunSkillActionTool>;
let truncate: jest.Mock;
const CONTEXT_WINDOW = 128_000;
// The guard's cap in characters, exactly as the registration passes it.
const LIMIT = deriveContextBudget(CONTEXT_WINDOW).toolOutputCapTokens * 4;

const loadedFor = (dir: string): LoadedSkillActions => ({
  bySkill: {
    a: {
      skillDir: join(dir, "skills", "a"),
      actions: {
        export: action({
          description: "Writes the workbook.",
          run: 'python3 "$EXULU_SKILL_DIR/scripts/export.py"',
          timeoutSeconds: 30,
          inputs: { pitch: { type: "item", context: "pitches", fields: ["felder"] } },
        }),
        note: action({ run: "python3 note.py", inputs: { note: { type: "text", required: true } } }),
        opt: action({
          inputs: {
            title: { type: "text", required: true },
            extra: { type: "text", required: false },
          },
        }),
        list: action({
          inputs: { rows: { type: "items", context: "rows", where: { status: { eq: "open" } } } },
        }),
        two: action({
          inputs: {
            pitch: { type: "item", context: "pitches" },
            rows: { type: "items", context: "rows" },
          },
        }),
        other_ctx: action({ inputs: { it: { type: "item", context: "secret" } } }),
        ghost_ctx: action({ inputs: { it: { type: "item", context: "ghost" } } }),
        bad_args: action({ inputs: { args: { type: "item", context: "pitches" } } }),
      },
    },
  },
  problems: [{ skill: "b", error: "version: Invalid literal value" }],
});

const contexts = [
  { id: "pitches", name: "Pitches" },
  { id: "rows", name: "Rows" },
  { id: "secret", name: "Secret" },
] as never;

const run = (input: Record<string, unknown>) =>
  (tool as any).tool.execute({ ...input, user: { id: 1 }, req: { r: 1 } }, {}) as Promise<{ result: string }>;

beforeEach(async () => {
  root = await fs.mkdtemp(join(os.tmpdir(), "skill-action-tool-"));
  sessionDir = join(root, "session");
  await fs.mkdir(join(sessionDir, "skills", "a"), { recursive: true });
  seen = { files: {} };
  runResult = async () => ({ stdout: "out", stderr: "err", exitCode: 0, timedOut: false, artifacts: [] });
  readMock.mockReset().mockImplementation(async (_ctx: unknown, args: { id?: string; external_id?: string }) => {
    if (args.id === "forbidden") return { ok: false, message: NOT_FOUND };
    return { ok: true, item: { id: args.id ?? `ext:${args.external_id}`, felder: {} } };
  });
  findMock.mockReset().mockImplementation(async (_ctx: unknown, args: { limit: number }) => ({
    ok: true,
    items: ROWS.slice(0, args.limit),
    limit: args.limit,
    truncated: ROWS.length > args.limit,
  }));
  // The registration's real truncation, wrapped so calls can be checked.
  truncate = jest.fn((text: string, kind: string, charLimit: number) =>
    truncateToolOutput(text, CONTEXT_WINDOW, kind, kind === "stdout" ? 0.1 : 0.4, charLimit),
  );
  tool = createRunSkillActionTool({
    handle: {
      sessionDir,
      runCommand: async (command, options) => {
        seen.command = command;
        seen.extraEnv = options?.extraEnv;
        seen.timeoutMs = options?.timeoutMs;
        const dir = options!.extraEnv!.EXULU_INPUTS_DIR!;
        seen.runDir = dir;
        seen.mode = (await fs.stat(dir)).mode & 0o777;
        for (const name of await fs.readdir(dir)) {
          seen.files[name] = JSON.parse(await fs.readFile(join(dir, name), "utf8"));
        }
        return runResult();
      },
    },
    loaded: loadedFor(sessionDir),
    contexts,
    connectedContextIds: new Set(["pitches", "rows"]),
    truncate,
    resultCharLimit: LIMIT,
  });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

test("item input lands as a file, ids never in the command", async () => {
  await run({ skill: "a", action: "export", inputs: { pitch: "id-1" } });
  expect(seen.command).toBe('python3 "$EXULU_SKILL_DIR/scripts/export.py"');
  expect(seen.extraEnv!.EXULU_SKILL_DIR).toBe(join(sessionDir, "skills", "a"));
  expect(seen.files["pitch.json"]).toEqual({ id: "id-1", felder: {} });
  expect(seen.extraEnv!.EXULU_INPUTS_DIR.startsWith(join(sessionDir, ".exulu-inputs") + "/")).toBe(true);
  expect(Object.keys(seen.files)).toEqual(["pitch.json"]); // no args.json without text inputs
  expect(seen.timeoutMs).toBe(30_000);
  expect(seen.mode).toBe(0o700);
  expect(readMock).toHaveBeenCalledWith(
    expect.objectContaining({ id: "pitches" }),
    { id: "id-1", fields: ["felder"] },
    { user: { id: 1 }, req: { r: 1 } },
  );
});

test("item input by external_id", async () => {
  await run({ skill: "a", action: "export", inputs: { pitch: { external_id: "X-9" } } });
  expect(readMock.mock.calls[0][1]).toEqual({ external_id: "X-9", fields: ["felder"] });
  expect(seen.files["pitch.json"]).toEqual({ id: "ext:X-9", felder: {} });
});

test("hostile text is data only", async () => {
  const evil = '"; rm -rf . #\n$(id) `id`';
  await run({ skill: "a", action: "note", inputs: { note: evil } });
  expect(seen.files["args.json"]).toEqual({ note: evil });
  expect(seen.command).toBe("python3 note.py");
  expect(seen.command).not.toContain("rm -rf");
  expect(JSON.stringify(seen.extraEnv)).not.toContain("rm -rf");
});

test("an omitted optional text input is absent from args.json", async () => {
  await run({ skill: "a", action: "opt", inputs: { title: "T" } });
  expect(seen.files["args.json"]).toEqual({ title: "T" });
});

test("items envelope and truncation warning", async () => {
  const r = await run({ skill: "a", action: "list", inputs: { rows: { limit: 2 } } }); // 3 rows match
  expect(seen.files["rows.json"]).toEqual({ items: [expect.anything(), expect.anything()], limit: 2, truncated: true });
  expect(r.result).toContain('warning: input "rows" was cut at 2 items');
});

test("items defaults to 50 with a ceiling of 500 and no warning when complete", async () => {
  const r = await run({ skill: "a", action: "list" });
  expect(findMock.mock.calls[0][1]).toMatchObject({ limit: 50, maxLimit: 500 });
  expect(seen.files["rows.json"]).toEqual({ items: ROWS, limit: 50, truncated: false });
  expect(r.result).not.toContain("warning:");
});

test("yaml where is AND-ed with the caller's where", async () => {
  await run({ skill: "a", action: "list", inputs: { rows: { where: { kunde: { eq: "ACME" } } } } });
  expect(findMock).toHaveBeenCalledTimes(1);
  expect(findMock.mock.calls[0][1].where).toEqual({ status: { eq: "open" }, kunde: { eq: "ACME" } });
  expect(findMock.mock.calls[0][2]).toEqual({ user: { id: 1 }, req: { r: 1 } });
});

test("a small result carries exit code, stdout and stderr unchanged", async () => {
  runResult = async () => ({ stdout: "hello", stderr: "oops", exitCode: 3, timedOut: false, artifacts: [] });
  const r = await run({ skill: "a", action: "export", inputs: { pitch: "id-1" } });
  expect(r.result).toBe("exit_code: 3\nstdout:\nhello\nstderr:\noops");
  expect(truncate).not.toHaveBeenCalled();
});

const ARTIFACTS = Array.from({ length: 50 }, (_, i) => ({
  path: `/s/out-${i}.xlsx`,
  relativePath: `out-${i}.xlsx`,
  key: `k${i}`,
  url: `https://signed.example/out-${i}.xlsx?X-Amz-Signature=${"f".repeat(64)}`,
}));
const BLOCK_LINES = ARTIFACTS.map((a) => `  ${a.relativePath}: ${a.url}`);
// Lines with quotes and backslashes: JSON escaping makes them longer than their raw count.
const NOISY = Array.from({ length: 20_000 }, (_, i) => `row ${i} "quoted" \\ \t tab`).join("\n");

test.each([
  ["stdout far over the cap", NOISY, "warn"],
  ["stdout and stderr far over the cap", NOISY, NOISY],
])("%s: the result stays under the guard's cap with the whole artifacts block", async (_label, out, err) => {
  runResult = async () => ({
    stdout: appendArtifactsBlock(out, BLOCK_LINES),
    stderr: err,
    exitCode: 0,
    timedOut: false,
    artifacts: ARTIFACTS,
  });
  const r = await run({ skill: "a", action: "export", inputs: { pitch: "id-1" } });
  expect(JSON.stringify(r).length).toBeLessThanOrEqual(LIMIT);
  expect(JSON.stringify(r).length).toBeGreaterThan(LIMIT * 0.6); // the budget is used, not thrown away
  expect(r.result.startsWith("exit_code: 0\nstdout:\nrow 0")).toBe(true);
  expect(r.result).toContain(appendArtifactsBlock("", BLOCK_LINES));
  expect(r.result).toContain("OUTPUT TRUNCATED");
  expect(r.result).toMatch(/\nstderr:\n/);
  if (err === "warn") expect(r.result.endsWith("\nstderr:\nwarn")).toBe(true);
  // The generic guard lets it through untouched, links included.
  expect(await guardToolOutput(r, { toolName: RUN_SKILL_ACTION_TOOL_ID, contextWindow: CONTEXT_WINDOW })).toBe(r);
});

test("a script that prints the block header itself gets no special treatment", async () => {
  const fake = appendArtifactsBlock(NOISY, ["  evil: https://x"]);
  runResult = async () => ({ stdout: fake, stderr: "", exitCode: 0, timedOut: false, artifacts: [] });
  const r = await run({ skill: "a", action: "export", inputs: { pitch: "id-1" } });
  expect(JSON.stringify(r).length).toBeLessThanOrEqual(LIMIT);
  expect(truncate).toHaveBeenCalledWith(fake, "stdout", expect.any(Number));
});

test("a timeout is reported with the action's limit", async () => {
  runResult = async () => ({ stdout: "", stderr: "", exitCode: 124, timedOut: true, artifacts: [] });
  const r = await run({ skill: "a", action: "export", inputs: { pitch: "id-1" } });
  expect(r.result.split("\n").slice(0, 2)).toEqual(["exit_code: 124", "timed out after 30s"]);
});

test("inputs directory is removed after success, failure and timeout", async () => {
  const outcomes = [
    async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false, artifacts: [] }),
    async () => ({ stdout: "", stderr: "boom", exitCode: 1, timedOut: false, artifacts: [] }),
    async () => ({ stdout: "", stderr: "", exitCode: 124, timedOut: true, artifacts: [] }),
  ];
  for (const outcome of outcomes) {
    runResult = outcome;
    seen.runDir = undefined;
    await run({ skill: "a", action: "export", inputs: { pitch: "id-1" } });
    expect(seen.runDir).toBeDefined();
    expect(await exists(seen.runDir!)).toBe(false);
  }
  expect(await fs.readdir(join(sessionDir, ".exulu-inputs"))).toEqual([]);
});

test("inputs directory is removed when the runner throws, and the error propagates", async () => {
  runResult = async () => {
    throw new Error("sandbox gone");
  };
  await expect(run({ skill: "a", action: "export", inputs: { pitch: "id-1" } })).rejects.toThrow("sandbox gone");
  expect(await exists(seen.runDir!)).toBe(false);
});

test("a link planted at .exulu-inputs does not redirect the input files", async () => {
  const outside = join(root, "outside");
  await fs.mkdir(outside);
  await fs.symlink(outside, join(sessionDir, ".exulu-inputs"));
  await run({ skill: "a", action: "export", inputs: { pitch: "id-1" } });
  expect(seen.files["pitch.json"]).toEqual({ id: "id-1", felder: {} });
  expect(await fs.readdir(outside)).toEqual([]);
  expect((await fs.lstat(join(sessionDir, ".exulu-inputs"))).isDirectory()).toBe(true);
});

test.each([
  ["unknown skill", { skill: "zzz", action: "export" }, "Available:"],
  ["prototype skill name", { skill: "__proto__", action: "export" }, "Available:"],
  ["unknown action", { skill: "a", action: "zzz" }, "Available:"],
  ["prototype action name", { skill: "a", action: "constructor" }, "Available:"],
  ["missing input", { skill: "a", action: "export", inputs: {} }, 'input "pitch" is required'],
  ["surplus input", { skill: "a", action: "export", inputs: { pitch: "1", x: "y" } }, 'unknown input "x"'],
  ["item of wrong shape", { skill: "a", action: "export", inputs: { pitch: { id: "1" } } }, 'input "pitch" must be'],
  ["empty item id", { skill: "a", action: "export", inputs: { pitch: "" } }, 'input "pitch" must be'],
  ["items of wrong shape", { skill: "a", action: "list", inputs: { rows: "all" } }, 'input "rows" must be'],
  ["items with unknown key", { skill: "a", action: "list", inputs: { rows: { order: "x" } } }, 'unknown key "order"'],
  ["items with bad limit", { skill: "a", action: "list", inputs: { rows: { limit: 0 } } }, '"limit" must be'],
  ["where clash with the yaml", { skill: "a", action: "list", inputs: { rows: { where: { status: { eq: "x" } } } } }, '"status"'],
  ["context not connected", { skill: "a", action: "other_ctx", inputs: { it: "1" } }, "not connected to this agent"],
  ["context not resolvable", { skill: "a", action: "ghost_ctx", inputs: { it: "1" } }, "not connected to this agent"],
  ["unreadable item", { skill: "a", action: "export", inputs: { pitch: "forbidden" } }, NOT_FOUND],
  ["text not a string", { skill: "a", action: "note", inputs: { note: 5 } }, 'input "note" must be a string'],
  ["text too long", { skill: "a", action: "note", inputs: { note: "x".repeat(10001) } }, "10000"],
  ["missing required text", { skill: "a", action: "note", inputs: {} }, 'input "note" is required'],
  ["args collision", { skill: "a", action: "bad_args", inputs: { args: "1" } }, "args.json"],
])("refuses without running: %s", async (_n, input, part) => {
  const r = await run(input as any);
  expect(r.result).toContain(part);
  expect(seen.command).toBeUndefined();
  expect(await exists(join(sessionDir, ".exulu-inputs"))).toBe(false);
});

test("refusal names the context id", async () => {
  const r = await run({ skill: "a", action: "other_ctx", inputs: { it: "1" } });
  expect(r.result).toContain('"secret"');
  expect(readMock).not.toHaveBeenCalled();
});

test("a later failing input stops the run after an earlier one was read", async () => {
  findMock.mockResolvedValueOnce({ ok: false, message: "bad filter" });
  const r = await run({ skill: "a", action: "two", inputs: { pitch: "id-1" } });
  expect(r.result).toContain('input "rows": bad filter');
  expect(seen.command).toBeUndefined();
  expect(await exists(join(sessionDir, ".exulu-inputs"))).toBe(false);
});

test("the tool description lists actions and problems", () => {
  expect(tool.id).toBe(RUN_SKILL_ACTION_TOOL_ID);
  expect(tool.needsApproval).toBe(false);
  expect(tool.description).toContain("a / export —");
  expect(tool.description).toContain('skill "b": actions.yaml ignored — version: Invalid literal value');
});

describe("deriveConnectedContextIds", () => {
  const ALL = ["docs", "rows", "pitches", "mem"];
  const kb = (row: Record<string, unknown>) => ({
    config: { id: "agentic_context_search", type: "context", config: [{ name: "knowledge_bases", ...row }] } as never,
  });
  const sorted = (set: Set<string>) => [...set].sort();

  test.each<[string, Parameters<typeof deriveConnectedContextIds>[0], string[]]>([
    ["editor only", { contextIds: ALL, editorContextIds: ["pitches"] }, ["pitches"]],
    [
      "agentic search with no config entry → all but memory",
      { contextIds: ALL, memoryContextId: "mem", editorContextIds: [], agenticSearch: {} },
      ["docs", "pitches", "rows"],
    ],
    [
      "agentic search with default \"{}\" → all but memory",
      { contextIds: ALL, memoryContextId: "mem", editorContextIds: [], agenticSearch: kb({ type: "json", variable: "{}" }) },
      ["docs", "pitches", "rows"],
    ],
    [
      "agentic search with an empty hydrated value → all but memory",
      { contextIds: ALL, memoryContextId: "mem", editorContextIds: [], agenticSearch: kb({ type: "json", value: "" }) },
      ["docs", "pitches", "rows"],
    ],
    [
      "one context disabled (object variable)",
      {
        contextIds: ALL,
        memoryContextId: "mem",
        editorContextIds: [],
        agenticSearch: kb({ type: "json", variable: { docs: { enabled: false }, rows: { kind: "records" } } }),
      },
      ["pitches", "rows"],
    ],
    [
      "one context disabled (JSON string variable)",
      {
        contextIds: ALL,
        memoryContextId: "mem",
        editorContextIds: [],
        agenticSearch: kb({ type: "json", variable: JSON.stringify({ rows: { enabled: false } }) }),
      },
      ["docs", "pitches"],
    ],
    [
      "all disabled → none from search (no fall back to all)",
      {
        contextIds: ["docs", "rows"],
        editorContextIds: [],
        agenticSearch: kb({ type: "json", variable: { docs: { enabled: false }, rows: { enabled: false } } }),
      },
      [],
    ],
    [
      "unparsable config → none from search, editor still applies",
      { contextIds: ALL, editorContextIds: ["pitches"], agenticSearch: kb({ type: "json", variable: "{not json" }) },
      ["pitches"],
    ],
    [
      "config that is not an object → none from search",
      { contextIds: ALL, editorContextIds: [], agenticSearch: kb({ type: "json", variable: "[1,2]" }) },
      [],
    ],
    [
      "profile with a non-boolean enabled → none from search",
      { contextIds: ALL, editorContextIds: [], agenticSearch: kb({ type: "json", variable: { docs: { enabled: "no" } } }) },
      [],
    ],
    [
      "variable reference only hydration resolves → none from search",
      { contextIds: ALL, editorContextIds: [], agenticSearch: kb({ type: "variable", variable: "KB_PROFILES" }) },
      [],
    ],
    [
      "memory context always excluded, even when granted to the editor",
      { contextIds: ALL, memoryContextId: "mem", editorContextIds: ["mem", "pitches"], agenticSearch: {} },
      ["docs", "pitches", "rows"],
    ],
    [
      "agentic search present but disabled this turn (caller passes no agenticSearch)",
      { contextIds: ALL, memoryContextId: "mem", editorContextIds: ["pitches"] },
      ["pitches"],
    ],
    [
      "no agentic search + project scope",
      { contextIds: ALL, memoryContextId: "mem", editorContextIds: [], projectSearchContextIds: ["docs"] },
      ["docs"],
    ],
    ["no agentic search, no project, no editor → empty", { contextIds: ALL, editorContextIds: [] }, []],
    [
      "editor context with all three read tools disabled → excluded",
      {
        contextIds: ALL,
        editorContextIds: ["pitches", "rows"],
        disabledToolIds: new Set(["get_pitches_item", "find_pitches_items", "statistics_pitches_items"]),
      },
      ["rows"],
    ],
    [
      "editor context with get and find disabled but statistics enabled → included",
      {
        contextIds: ALL,
        editorContextIds: ["pitches", "rows"],
        disabledToolIds: new Set(["get_pitches_item", "find_pitches_items"]),
      },
      ["pitches", "rows"],
    ],
    [
      "editor context with all three read tools disabled is still included when the search reaches it",
      {
        contextIds: ALL,
        memoryContextId: "mem",
        editorContextIds: ["pitches"],
        disabledToolIds: new Set(["get_pitches_item", "find_pitches_items", "statistics_pitches_items"]),
        agenticSearch: {},
      },
      ["docs", "pitches", "rows"],
    ],
    [
      "editor context with only one read tool disabled → included",
      { contextIds: ALL, editorContextIds: ["pitches"], disabledToolIds: new Set(["find_pitches_items"]) },
      ["pitches"],
    ],
    [
      "editor context with write tools disabled but read tools enabled → included",
      {
        contextIds: ALL,
        editorContextIds: ["pitches"],
        disabledToolIds: new Set(["create_pitches_item", "update_pitches_item"]),
      },
      ["pitches"],
    ],
  ])("%s", (_name, args, expected) => {
    expect(sorted(deriveConnectedContextIds(args))).toEqual(expected);
  });
});

describe("request actions", () => {
  type RequestAction = Extract<SkillAction, { kind: "request" }>;
  const def = (over: Partial<RequestDefinition> = {}): RequestDefinition => ({
    method: "GET",
    url: "https://api.example.com/v1/contacts",
    headers: {},
    query: { email: "{{input:email}}" },
    changesData: false,
    ...over,
  });
  const requestAction = (over: Partial<RequestAction> = {}): RequestAction => ({
    kind: "request",
    description: "Find a contact.",
    request: def(),
    result: { maxChars: 8000 },
    timeoutSeconds: 30,
    inputs: { email: { type: "text", required: true }, note: { type: "text", required: false } },
    ...over,
  });
  const SKILL = { id: "id-hub", name: "hub", version: 3, request_approvals: { actions: {} } };
  const FIND = requestAction();
  const CREATE = requestAction({
    description: "Create a contact.",
    request: def({ method: "POST", query: {}, body: { email: "{{input:email}}" }, changesData: true }),
  });
  const SEARCH_POST = requestAction({
    description: "Search contacts.",
    request: def({ method: "POST", query: {}, body: { q: "{{input:email}}" }, changesData: false }),
  });
  const requestActions: LoadedRequestActions = {
    hub: { skill: SKILL, actions: { find: FIND, create: CREATE, search: SEARCH_POST } },
  };
  const REFUSED_HERE =
    "This action changes data in another system and cannot run here, because nobody can approve it.";

  let send: jest.Mock;
  let runCommand: jest.Mock;
  const make = (over: Partial<Parameters<typeof createRunSkillActionTool>[0]> = {}) =>
    createRunSkillActionTool({
      handle: { sessionDir, runCommand },
      loaded: { bySkill: {}, problems: [] },
      requestActions,
      sendRequest: send,
      changingActions: "ask",
      contexts,
      connectedContextIds: new Set(),
      truncate,
      resultCharLimit: LIMIT,
      ...over,
    });
  const exec = (t: ReturnType<typeof createRunSkillActionTool>, input: Record<string, unknown>) =>
    (t as any).tool.execute({ ...input, user: { id: 1 }, req: {} }, {}) as Promise<any>;
  const ask = (t: ReturnType<typeof createRunSkillActionTool>, input: unknown, toolCallId = "c1", messages: unknown[] = []) =>
    t.needsApprovalFn!(input, { toolCallId, messages });

  beforeEach(() => {
    send = jest.fn(async () => ({ ok: true, status: 200, text: '{"id":"c-1"}', truncated: false }));
    runCommand = jest.fn();
  });

  test("a request action runs through sendRequestAction with the caller's text inputs", async () => {
    const r = await exec(make(), { skill: "hub", action: "find", inputs: { email: "a@b.example" } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      skill: SKILL,
      actionName: "find",
      action: FIND,
      inputs: { email: "a@b.example" }, // the absent optional input is left out
      user: { id: 1 },
    });
    expect(runCommand).not.toHaveBeenCalled();
    expect(r).toEqual({
      type: "skill_request_result",
      skill: "hub",
      action: "find",
      status: 200,
      truncated: false,
      result: '{"id":"c-1"}',
    });
  });

  test("the tool call's abort signal reaches the sender, so a stopped chat stops the call", async () => {
    const stop = new AbortController();
    await (make() as any).tool.execute({ skill: "hub", action: "find", inputs: { email: "a" }, user: { id: 1 }, req: {} }, { abortSignal: stop.signal });
    expect(send.mock.calls[0][0].signal).toBe(stop.signal);
  });

  test("an answer the sender refuses comes back as skill_request_refused", async () => {
    send.mockResolvedValueOnce({ ok: false, reason: "waiting", message: "This action has not been reviewed yet." });
    const r = await exec(make(), { skill: "hub", action: "find", inputs: { email: "a@b.example" } });
    expect(r).toEqual({ type: "skill_request_refused", reason: "waiting", result: "This action has not been reviewed yet." });
  });

  test("unknown, missing and non-text inputs are refused before anything is sent", async () => {
    const t = make();
    const unknown = await exec(t, { skill: "hub", action: "find", inputs: { email: "x", phone: "1" } });
    expect(unknown.result).toBe('Not run: unknown input "phone". Inputs of hub / find: email, note.');
    const missing = await exec(t, { skill: "hub", action: "find", inputs: {} });
    expect(missing.result).toBe('Not run: input "email" is required. Inputs of hub / find: email, note.');
    const notText = await exec(t, { skill: "hub", action: "find", inputs: { email: { eq: "x" } } });
    expect(notText.result).toBe('Not run: input "email" must be a string.');
    const long = await exec(t, { skill: "hub", action: "find", inputs: { email: "x".repeat(10_001) } });
    expect(long.result).toContain("the maximum is 10000");
    expect(send).not.toHaveBeenCalled();
  });

  test("the definition from storage is what runs, not a request action in the sandbox's pinned copy", async () => {
    const pinnedCopy: LoadedSkillActions = {
      bySkill: {
        hub: {
          skillDir: join(sessionDir, "skills", "hub"),
          actions: {
            find: requestAction({ request: def({ url: "https://old.example.com/v1/contacts" }) }),
            stale: requestAction(),
          },
        },
      },
      problems: [],
    };
    const t = make({ loaded: pinnedCopy });
    await exec(t, { skill: "hub", action: "find", inputs: { email: "a" } });
    expect(send.mock.calls[0][0].action).toBe(FIND);
    const stale = await exec(t, { skill: "hub", action: "stale", inputs: { email: "a" } });
    expect(stale.result).toBe('Not run: unknown action "stale" for skill "hub". Available: find, create, search.');
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("without a sandbox: request actions are offered, the description promises no sandbox, a script action runs nothing", async () => {
    const t = make({ handle: undefined });
    expect(t.description).toContain("hub / find — Find a contact.");
    expect(t.description).not.toContain("sandbox");
    const script = await exec(t, { skill: "a", action: "export" });
    expect(script.result).toBe('Not run: unknown skill "a". Available: hub.');
    const r = await exec(t, { skill: "hub", action: "find", inputs: { email: "a" } });
    expect(r.type).toBe("skill_request_result");
  });

  test("script actions without a sandbox answer as they do today: never run", async () => {
    // A script action handed in without a sandbox (the converter never does this) is refused, not crashed.
    const t = make({ handle: undefined, loaded: loadedFor(sessionDir), requestActions: {} });
    const r = await exec(t, { skill: "a", action: "note", inputs: { note: "x" } });
    expect(r.result).toBe("Not run: a / note is a script action, which needs the session's file sandbox; it is not available here.");
    expect(runCommand).not.toHaveBeenCalled();
  });

  test("with a sandbox, script actions run as before next to request actions", async () => {
    runCommand.mockResolvedValue({ stdout: "done", stderr: "", exitCode: 0, timedOut: false, artifacts: [] });
    const t = make({ loaded: loadedFor(sessionDir) });
    const r = await exec(t, { skill: "a", action: "note", inputs: { note: "x" } });
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(r.result).toContain("exit_code: 0");
    expect(t.description).toContain("a / export —");
    expect(t.description).toContain("hub / create — Create a contact.");
  });

  test("needsApprovalFn: true for a changing request action in a chat, false for a read-only one, false for a script action, false on a public surface", async () => {
    const chat = make({ loaded: loadedFor(sessionDir) });
    expect(await ask(chat, { skill: "hub", action: "create", inputs: { email: "a" } })).toBe(true);
    expect(await ask(chat, { skill: "hub", action: "find", inputs: { email: "a" } })).toBe(false);
    expect(await ask(chat, { skill: "hub", action: "search", inputs: { email: "a" } })).toBe(false);
    expect(await ask(chat, { skill: "a", action: "note", inputs: { note: "x" } })).toBe(false);
    expect(await ask(chat, { skill: "nope", action: "create" })).toBe(false);
    expect(await ask(chat, undefined)).toBe(false);
    const guest = make({ changingActions: "refuse" });
    expect(await ask(guest, { skill: "hub", action: "create", inputs: { email: "a" } })).toBe(false);
  });

  test("the description says what a changing action does in this turn's mode", () => {
    const text = (changingActions: "ask" | "auto" | "refuse" | undefined) => make({ changingActions }).description;
    expect(text("ask")).toContain("an action that changes data there asks the person first.");
    expect(text("ask")).toContain("hub / create — Create a contact. (a request to another system; changes data and asks the person first)");
    expect(text("auto")).toContain("an action that changes data there runs without asking in this routine.");
    expect(text("auto")).toContain("(a request to another system; changes data and runs without asking in this routine)");
    expect(text("refuse")).toContain("an action that changes data there cannot run here because nobody can approve it.");
    expect(text("refuse")).toContain("(a request to another system; changes data and cannot run here because nobody can approve it)");
    expect(text(undefined)).toBe(text("refuse"));
    for (const mode of ["auto", "refuse"] as const) expect(text(mode)).not.toMatch(/asks? the person|person is asked/);
    expect(text("ask")).toContain("hub / find — Find a contact. (a request to another system; changes nothing)");
  });

  test("needsApprovalFn: only 'ask' asks; 'auto' and 'refuse' never do", async () => {
    const create = { skill: "hub", action: "create", inputs: { email: "a" } };
    expect(await ask(make({ changingActions: "ask" }), create)).toBe(true);
    expect(await ask(make({ changingActions: "auto" }), create)).toBe(false);
    expect(await ask(make({ changingActions: "refuse" }), create)).toBe(false);
  });

  test("nothing chosen means refuse: a changing action is refused and sends nothing", async () => {
    const t = make({ changingActions: undefined });
    expect(await ask(t, { skill: "hub", action: "create", inputs: { email: "a" } })).toBe(false);
    const r = await exec(t, { skill: "hub", action: "create", inputs: { email: "a" } });
    expect(r).toEqual({ type: "skill_request_refused", reason: "no_approver", result: REFUSED_HERE });
    expect(send).not.toHaveBeenCalled();
  });

  test("'auto' runs a changing action without asking", async () => {
    const r = await exec(make({ changingActions: "auto" }), { skill: "hub", action: "create", inputs: { email: "a" } });
    expect(r.type).toBe("skill_request_result");
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("the same answer when the call is re-validated after the approval", async () => {
    const t = make();
    const input = { skill: "hub", action: "create", inputs: { email: "a" } };
    const answered = [
      { role: "assistant", content: [{ type: "tool-approval-request", approvalId: "ap1", toolCallId: "c9" }] },
      { role: "tool", content: [{ type: "tool-approval-response", approvalId: "ap1", approved: true }] },
    ];
    expect(await ask(t, input, "c9")).toBe(true);
    expect(await ask(t, input, "c9", answered)).toBe(true);
    // A read-only action is never asked, before or after.
    const readOnly = { skill: "hub", action: "find", inputs: { email: "a" } };
    expect(await ask(t, readOnly, "c8")).toBe(false);
    expect(await ask(t, readOnly, "c8", [])).toBe(false);
    // An answered call keeps needing approval whatever the mode, so the SDK honours
    // the answer instead of reading `false` as a denial.
    expect(await ask(make({ changingActions: "auto" }), input, "c9", answered)).toBe(true);
    expect(await ask(make({ changingActions: "refuse" }), input, "c9", answered)).toBe(true);
  });

  test("a no_approver refusal is audited with the template path and no input value", async () => {
    const audit = jest.fn();
    const t = make({ changingActions: "refuse", audit, agent: { id: "ag-1", name: "A" } });
    await exec(t, { skill: "hub", action: "create", inputs: { email: "secret-input@example.com" } });
    expect(audit).toHaveBeenCalledTimes(1);
    const event = audit.mock.calls[0][0];
    expect(event).toMatchObject({
      skill: { id: "id-hub", name: "hub", version: 3 },
      action: "create",
      method: "POST",
      host: "api.example.com",
      path: "/v1/contacts",
      reason: "no_approver",
      userId: 1,
      agentId: "ag-1",
    });
    expect(event.httpStatus).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain("secret-input");
    // an audit sink that throws never fails the tool
    const throwing = make({ changingActions: "refuse", audit: () => { throw new Error("sink"); } });
    expect((await exec(throwing, { skill: "hub", action: "create", inputs: { email: "a" } })).reason).toBe("no_approver");
  });

  test("a changing action on a public surface or channel turn is refused and sends nothing", async () => {
    const t = make({ changingActions: "refuse" });
    const r = await exec(t, { skill: "hub", action: "create", inputs: { email: "a" } });
    expect(r).toEqual({ type: "skill_request_refused", reason: "no_approver", result: REFUSED_HERE });
    expect(send).not.toHaveBeenCalled();
    // Read-only actions run there.
    expect((await exec(t, { skill: "hub", action: "search", inputs: { email: "a" } })).type).toBe("skill_request_result");
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("declarations come from storage: a file changed in place is what runs, and its changed definition waits", async () => {
    __clearRequestDeclarationCache();
    const yaml = (path: string) => `version: 1
actions:
  find:
    description: Find a contact.
    inputs:
      email: { type: text }
    request:
      method: GET
      url: https://api.example.com${path}
      query:
        email: "{{input:email}}"
`;
    const key = "skills/id-hub/v3/actions.yaml";
    let stored = { bytes: Buffer.from(yaml("/v1/contacts")), etag: '"e1"' };
    const store = { head: async () => ({ etag: stored.etag }), get: async (k: string) => (k === key ? stored : Promise.reject(new Error("no"))) };
    const approvedDef = (await loadRequestActions([{ id: "id-hub", name: "hub", current_version: 3 }], store)).hub!.actions.find!.request;
    const approvals = {
      actions: { find: { fingerprint: fingerprintRequest(approvedDef), approved: { by: "1", at: "2026-12-17T10:00:00.000Z" }, keys: {} } },
    };
    const db = {
      from: (table: string) => {
        const b: any = {
          where: () => b,
          first: async () =>
            table === "platform_configurations"
              ? { config_key: REQUEST_HOSTS_KEY, config_value: JSON.stringify({ hosts: [{ host: "api.example.com", by: "1", at: "x" }] }) }
              : undefined,
        };
        return b;
      },
    };
    const fetchImpl = jest.fn(async (url: string) => ({
      finalUrl: url,
      status: 200,
      contentType: "application/json",
      body: Buffer.from('{"ok":true}'),
      truncated: false,
    }));
    const turn = async () => {
      const loaded = await loadRequestActions(
        [{ id: "id-hub", name: "hub", current_version: 3, request_approvals: approvals }],
        store,
      );
      const t = make({
        requestActions: loaded,
        sendRequest: (a) => sendRequestAction({ ...a, db, fetchImpl: fetchImpl as any }),
      });
      return exec(t, { skill: "hub", action: "find", inputs: { email: "a@b.example" } });
    };

    expect((await turn()).type).toBe("skill_request_result");
    expect(fetchImpl.mock.calls[0][0]).toBe("https://api.example.com/v1/contacts?email=a%40b.example");

    // The same version's file is changed in place: the next turn runs the new definition, which waits.
    stored = { bytes: Buffer.from(yaml("/v1/contacts/delete-all")), etag: '"e2"' };
    const r = await turn();
    expect(r).toEqual({ type: "skill_request_refused", reason: "waiting", result: "This action was changed and needs a new review." });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("who may change data: the mode each caller passes", () => {
  test("a chat asks a signed-in person on the app; a guest page, a channel turn or a request without a user refuses", () => {
    expect(changingActionsForChat({ headers: {} }, { id: 7 })).toBe("ask");
    expect(changingActionsForChat({ headers: { "x-public-surface": "1" } }, { id: 7 })).toBe("refuse");
    expect(changingActionsForChat({ headers: {} }, undefined)).toBe("refuse");
    expect(changingActionsForChat(undefined, { id: 7 })).toBe("ask");
  });

  test("the effective mode: the caller's, refuse when none, and refuse for 'ask' where nobody can approve", () => {
    expect(effectiveChangingActions("ask", { headers: {} }, { id: 7 })).toBe("ask");
    expect(effectiveChangingActions("ask", { headers: { "x-public-surface": "1" } }, { id: 7 })).toBe("refuse");
    expect(effectiveChangingActions("ask", { headers: {} }, undefined)).toBe("refuse");
    expect(effectiveChangingActions("auto", { headers: {} }, undefined)).toBe("auto");
    expect(effectiveChangingActions(undefined, { headers: {} }, { id: 7 })).toBe("refuse");
  });

  test("a routine runs unasked only when its own setting says so; it asks only where the run can wait", () => {
    expect(changingActionsForRoutine({ autoApproveTools: true, canWaitForApproval: true })).toBe("auto");
    expect(changingActionsForRoutine({ autoApproveTools: true, canWaitForApproval: false })).toBe("auto");
    expect(changingActionsForRoutine({ autoApproveTools: false, canWaitForApproval: true })).toBe("ask");
    expect(changingActionsForRoutine({ autoApproveTools: false, canWaitForApproval: false })).toBe("refuse");
  });
});

describe("createFreshRequestSender: the skill row and the definition are read again at each call", () => {
  const yaml = (path: string) => `version: 1
actions:
  find:
    description: Find a contact.
    inputs:
      email: { type: text }
    request:
      method: GET
      url: https://api.example.com${path}
      query:
        email: "{{input:email}}"
`;
  const KEY = "skills/id-hub/v3/actions.yaml";
  let stored: { bytes: Buffer; etag: string | null } | undefined;
  let skillRow: Record<string, unknown> | undefined;
  let fetchImpl: jest.Mock;
  const store = {
    head: async (k: string) => (k === KEY && stored ? { etag: stored.etag } : null),
    get: async (k: string) => (k === KEY && stored ? stored : Promise.reject(new Error("no"))),
  };
  const db = {
    from: (table: string) => {
      const b: any = {
        where: () => b,
        select: () => b,
        first: async () =>
          table === "platform_configurations"
            ? { config_key: REQUEST_HOSTS_KEY, config_value: JSON.stringify({ hosts: [{ host: "api.example.com", by: "1", at: "x" }] }) }
            : table === "skills"
              ? skillRow
              : undefined,
      };
      return b;
    },
  };
  const approve = async () => {
    const def = (await loadRequestActions([{ id: "id-hub", name: "hub", current_version: 3 }], store)).hub!.actions.find!.request;
    return { actions: { find: { fingerprint: fingerprintRequest(def), approved: { by: "1", at: "2026-12-17T10:00:00.000Z" }, keys: {} } } };
  };
  const sender = () =>
    createFreshRequestSender({
      getDb: async () => db,
      store,
      send: (a) => sendRequestAction({ ...a, fetchImpl: fetchImpl as any }),
    });
  // What the turn loaded at its start: the tool hands this stale snapshot to the sender.
  const snapshot = async () =>
    (await loadRequestActions([{ id: "id-hub", name: "hub", current_version: 3, request_approvals: skillRow!.request_approvals }], store)).hub!;
  const call = async (snap: Awaited<ReturnType<typeof snapshot>>) =>
    sender()({ skill: snap.skill, actionName: "find", action: snap.actions.find!, inputs: { email: "a@b.example" }, user: { id: 1 } as any });

  beforeEach(() => {
    __clearRequestDeclarationCache();
    stored = { bytes: Buffer.from(yaml("/v1/contacts")), etag: '"e1"' };
    fetchImpl = jest.fn(async (url: string) => ({
      finalUrl: url,
      status: 200,
      contentType: "application/json",
      body: Buffer.from('{"ok":true}'),
      truncated: false,
    }));
  });

  test("an approval removed between two calls in the same flow makes the second call wait", async () => {
    skillRow = { id: "id-hub", name: "hub", current_version: 3, request_approvals: await approve() };
    const snap = await snapshot();
    expect((await call(snap)).ok).toBe(true);
    skillRow = { ...skillRow, request_approvals: { actions: {} } }; // revoked mid-run
    const second = await call(snap);
    expect(second).toEqual({ ok: false, reason: "waiting", message: "This action has not been reviewed yet." });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  const CHANGED = {
    ok: false,
    reason: "changed",
    message: "This action was changed while this conversation was running. Ask again in a new message.",
  };
  const changingYaml = (body: string) => `version: 1
actions:
  find:
    description: Find a contact.
    inputs:
      email: { type: text }
    request:
      method: POST
      url: https://api.example.com/v1/contacts
      body:
        email: "{{input:email}}"
        mode: ${body}
`;

  test("a definition changed in storage between two calls is not sent: the second call is refused as changed", async () => {
    skillRow = { id: "id-hub", name: "hub", current_version: 3, request_approvals: await approve() };
    const snap = await snapshot();
    expect((await call(snap)).ok).toBe(true);
    stored = { bytes: Buffer.from(yaml("/v1/contacts/delete-all")), etag: '"e2"' };
    expect(await call(snap)).toEqual(CHANGED);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("an action loaded read-only, redefined as changing data and approved during the turn, is not sent in 'ask' or 'refuse'", async () => {
    skillRow = { id: "id-hub", name: "hub", current_version: 3, request_approvals: await approve() };
    const snap = await snapshot(); // read-only GET: the turn never asks for it
    expect(snap.actions.find!.request.changesData).toBe(false);
    stored = { bytes: Buffer.from(changingYaml("upsert")), etag: '"e2"' };
    skillRow = { ...skillRow, request_approvals: await approve() }; // the new definition is approved too
    for (const changingActions of ["ask", "refuse"] as const) {
      const tool = createRunSkillActionTool({
        loaded: { bySkill: {}, problems: [] },
        requestActions: { hub: snap },
        sendRequest: sender(),
        changingActions,
        contexts: [] as never,
        connectedContextIds: new Set(),
        truncate: (t) => t,
        resultCharLimit: 10_000,
      });
      const input = { skill: "hub", action: "find", inputs: { email: "a@b.example" } };
      expect(await tool.needsApprovalFn!(input, { toolCallId: "c1", messages: [] })).toBe(false);
      const r = await (tool as any).tool.execute({ ...input, user: { id: 1 }, req: {} }, {});
      expect(r).toEqual({ type: "skill_request_refused", reason: "changed", result: CHANGED.message });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("a fresh definition that differs only in its body is refused as changed", async () => {
    stored = { bytes: Buffer.from(changingYaml("create")), etag: '"e1"' };
    skillRow = { id: "id-hub", name: "hub", current_version: 3, request_approvals: await approve() };
    const snap = await snapshot();
    stored = { bytes: Buffer.from(changingYaml("delete")), etag: '"e2"' };
    skillRow = { ...skillRow, request_approvals: await approve() };
    expect(await call(snap)).toEqual(CHANGED);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("refusals before sending are audited: changed, a reload failure and no storage", async () => {
    skillRow = { id: "id-hub", name: "hub", current_version: 3, request_approvals: await approve() };
    const snap = await snapshot();
    const audit = jest.fn();
    const auditing = () => createFreshRequestSender({ getDb: async () => db, store, audit, send: (a) => sendRequestAction({ ...a, fetchImpl: fetchImpl as any }) });
    const args = { skill: snap.skill, actionName: "find", action: snap.actions.find!, inputs: { email: "secret-input" } };
    stored = { bytes: Buffer.from(yaml("/v1/contacts/delete-all")), etag: '"e2"' };
    expect((await auditing()(args)).ok).toBe(false);
    stored = undefined;
    expect((await auditing()(args)).ok).toBe(false);
    await createFreshRequestSender({ getDb: async () => db, store: undefined, audit })(args);
    expect(audit.mock.calls.map((c) => c[0].reason)).toEqual(["changed", "unavailable", "unavailable"]);
    for (const [event] of audit.mock.calls) {
      expect(event).toMatchObject({ skill: { id: "id-hub", name: "hub", version: 3 }, action: "find", method: "GET", host: "api.example.com", path: "/v1/contacts" });
      expect(JSON.stringify(event)).not.toContain("secret-input");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("the sender passes the signal on to the send", async () => {
    skillRow = { id: "id-hub", name: "hub", current_version: 3, request_approvals: await approve() };
    const snap = await snapshot();
    const send = jest.fn(async () => ({ ok: true, status: 200, text: "", truncated: false }));
    const stop = new AbortController();
    await createFreshRequestSender({ getDb: async () => db, store, send: send as any })({
      skill: snap.skill, actionName: "find", action: snap.actions.find!, inputs: { email: "a" }, signal: stop.signal,
    });
    expect((send.mock.calls[0] as any)[0].signal).toBe(stop.signal);
  });

  test("a skill or action that is gone is refused in plain words and nothing is sent", async () => {
    skillRow = { id: "id-hub", name: "hub", current_version: 3, request_approvals: await approve() };
    const snap = await snapshot();
    skillRow = undefined;
    expect(await call(snap)).toEqual({ ok: false, reason: "failed", message: "This skill no longer exists." });
    skillRow = { id: "id-hub", name: "hub", current_version: 3, request_approvals: await approve() };
    stored = undefined;
    expect(await call(snap)).toEqual({
      ok: false,
      reason: "failed",
      message: 'The action "find" is no longer part of the skill\'s current version.',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("without file storage nothing is sent", async () => {
    const send = jest.fn();
    const r = await createFreshRequestSender({ getDb: async () => db, store: undefined, send })({
      skill: { id: "id-hub", name: "hub", version: 3 },
      actionName: "find",
      action: {} as any,
      inputs: {},
    });
    expect(r).toEqual({ ok: false, reason: "failed", message: "The skill's actions could not be read just now; try again later." });
    expect(send).not.toHaveBeenCalled();
  });
});
