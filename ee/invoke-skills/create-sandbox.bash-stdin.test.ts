/**
 * The agent-facing `bash` tool must never wait on input nobody will send, and must not run
 * forever. Production incident 2026-12-17: the model ran `grep … | sort | uniq -c | sort -rn |
 * head -30` with no file argument; grep read the never-closed stdin pipe, the command never
 * returned, and the chat turn hung without an error (nothing saved, session stuck "generating").
 * Same harness as create-sandbox.run-command.test.ts.
 */
jest.mock("@anthropic-ai/sandbox-runtime", () => ({
  SandboxManager: {
    initialize: jest.fn(async () => {}),
    wrapWithSandbox: jest.fn(async (cmd: string) => cmd),
    reset: jest.fn(async () => {}),
  },
}));
jest.mock("@SRC/uppy/index.ts", () => ({
  listS3ObjectsByPrefix: jest.fn(async () => []),
  getS3ObjectBytes: jest.fn(),
  uploadFile: jest.fn(async (_c: Buffer, key: string) => `bucket/user_7/${key}`),
  getPresignedUrl: jest.fn(async () => "https://signed"),
}));
jest.mock("@SRC/postgres/client", () => ({
  postgresClient: jest.fn(async () => ({ db: { from: () => ({ select: async () => [] }) } })),
}));
jest.mock("@SRC/exulu/system-dependencies.ts", () => ({ getNpmGlobalRoot: jest.fn(async () => null) }));
jest.mock("@SRC/utils/python-setup.ts", () => ({ getPythonVenvPath: () => undefined }));

import { createSessionSandbox, type SessionSandboxHandle } from "./create-sandbox";

const config = { fileUploads: { s3Bucket: "bucket" } } as any;
let handle: SessionSandboxHandle;
const bash = (command: string) =>
  (handle.tools.bash.execute as (i: { command: string }, o: unknown) => Promise<{ stdout: string; stderr: string; exitCode: number }>)(
    { command },
    { toolCallId: "t", messages: [] },
  );

beforeEach(async () => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
  handle = await createSessionSandbox(
    `jest-bashstdin-${process.pid}-${Math.random().toString(36).slice(2)}`,
    [],
    config,
    7,
    undefined,
    { projectId: null },
  );
});
afterEach(async () => {
  delete process.env.EXULU_SANDBOX_BASH_TIMEOUT_MS;
  await handle.cleanup();
  jest.restoreAllMocks();
});

test("a bash command that reads stdin gets end-of-input instead of waiting forever", async () => {
  const r = await bash("grep -o x | sort | uniq -c | sort -rn | head -30; echo after");
  expect(r.stdout).toContain("after");
}, 20000);

test("a bash command that never ends is killed after the timeout, with its whole pipeline", async () => {
  process.env.EXULU_SANDBOX_BASH_TIMEOUT_MS = "300";
  const started = Date.now();
  const r = await bash("sleep 30 | cat; echo done");
  // Far below the 30 s the command would take; generous, because the suite runs in parallel.
  expect(Date.now() - started).toBeLessThan(20000);
  expect(r.exitCode).toBe(124);
  expect(r.stdout).not.toContain("done");
  expect(r.stderr).toMatch(/timed out/i);
}, 25000);

test("runCommand does not wait on stdin either", async () => {
  const r = await handle.runCommand("cat; echo after", { timeoutMs: 15000 });
  expect(r.timedOut).toBe(false);
  expect(r.stdout).toContain("after");
}, 20000);

test("an ordinary bash command still reports stdout, stderr and its exit code", async () => {
  const r = await bash("echo out; echo err >&2; exit 3");
  expect(r.stdout).toContain("out");
  expect(r.stderr).toContain("err");
  expect(r.exitCode).toBe(3);
});
