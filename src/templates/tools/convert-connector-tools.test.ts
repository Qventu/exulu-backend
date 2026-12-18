import { z } from "zod";
import { convertExuluToolsToAiSdkTools } from "./convert-exulu-tools-to-ai-sdk-tools";
import { createConnectorTools } from "@EE/connectors/turn-tools";
import { ExuluTool } from "@SRC/exulu/tool";
import { SCRUBBED_OAUTH_TEXT } from "@SRC/exulu/auth/scrub-text";
import { sanitizeAuthPayloadsInUiMessages } from "@SRC/exulu/auth/sanitize-ui-messages";
import { getEnabledTools } from "@SRC/utils/enabled-tools";
import { postgresClient } from "@SRC/postgres/client";

jest.mock("@EE/agentic-retrieval/pipeline/index", () => ({ createAgenticRetrievalTool: jest.fn(() => undefined) }));
jest.mock("./session-file-read-tool", () => ({ createSessionFileReadTool: jest.fn(() => undefined) }));
jest.mock("./parse-document-tool", () => ({ createParseDocumentTool: jest.fn().mockReturnValue(undefined) }));
jest.mock("./view-document-page-tool", () => ({ createViewDocumentPageTool: jest.fn().mockReturnValue(undefined) }));
jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn() }));
jest.mock("@EE/invoke-skills/create-sandbox", () => ({ createSessionSandbox: jest.fn() }));
jest.mock("@EE/invoke-skills/project-sync", () => ({ resolveSandboxProjectId: jest.fn(async () => null) }));
jest.mock("@SRC/uppy", () => ({ getPresignedUrl: jest.fn(), headS3ObjectExact: jest.fn(), getS3ObjectBytesWithInfo: jest.fn() }));
jest.mock("@SRC/exulu/tool-output-offload", () => ({ guardToolOutput: jest.fn(async (v: unknown) => v) }));
jest.mock("@SRC/exulu/statistics", () => ({ updateStatistic: jest.fn() }));
jest.mock("@SRC/exulu/audit/logger", () => ({
  getAuditLogger: jest.fn(() => ({ shouldAuditTool: () => false, failClosed: false, record: jest.fn() })),
}));
jest.mock("@SRC/exulu/audit/emit-tool-call", () => ({ emitToolCallAudit: jest.fn(async () => undefined) }));
jest.mock("@EE/connectors/turn-tools", () => ({
  ...jest.requireActual("@EE/connectors/turn-tools"),
  createConnectorTools: jest.fn(),
}));
jest.mock("@SRC/exulu/app/singleton", () => ({ exuluApp: { get: jest.fn() } }));

const URL_TEXT = "https://auth.example.com/authorize?state=SECRETSTATE";
const connectTool = () =>
  new ExuluTool({
    id: "crm_search",
    name: "crm_search",
    category: "connector",
    description: "Find records",
    type: "function",
    inputSchema: z.object({}),
    config: [],
    needsApproval: false,
    execute: async () => ({ result: "crm is not connected", oauth: { authorizationUrl: URL_TEXT } }),
  });

const AGENT = { id: "a1", name: "A", tools: [{ id: "c1", type: "connector", config: [] }] } as never;
const factory = createConnectorTools as jest.Mock;

const convert = (opts: { user?: any; req?: any; changingActions?: any; canAnswerCards?: boolean; inRoutineRun?: boolean; agent?: any } = {}) =>
  convertExuluToolsToAiSdkTools(
    [] as never, [], [], [], [], [], ("user" in opts ? opts.user : { id: 7 }) as never, {} as never, "s1", opts.req, undefined, undefined, {} as never,
    (opts.agent ?? AGENT) as never, undefined, undefined, undefined, 7, undefined, undefined, undefined, undefined, opts.inRoutineRun,
    undefined, undefined, opts.changingActions, undefined, undefined, opts.canAnswerCards,
  ) as Promise<Record<string, any>>;

beforeEach(() => {
  factory.mockReset();
  factory.mockResolvedValue([connectTool()]);
  (postgresClient as jest.Mock).mockResolvedValue({ db: { marker: "db" } });
});

describe("connector tools in the converter", () => {
  test("an agent row of type connector adds the connector's tools", async () => {
    const tools = await convert({ changingActions: "ask", canAnswerCards: true });
    expect(Object.keys(tools)).toContain("crm_search");
    const args = factory.mock.calls[0][0];
    expect(args).toMatchObject({ changing: "ask", canAnswerCards: true, inRoutine: false, guest: false, db: { marker: "db" } });
    expect(args.agent.id).toBe("a1");
  });

  test("no connector row, no work", async () => {
    await convert({ agent: { id: "a1", name: "A", tools: [] } });
    expect(factory).not.toHaveBeenCalled();
  });

  test("a guest request gets none", async () => {
    const tools = await convert({ req: { headers: { "x-public-surface": "1" } } });
    expect(factory).not.toHaveBeenCalled();
    expect(Object.keys(tools)).not.toContain("crm_search");
    await convert({ user: undefined });
    expect(factory).not.toHaveBeenCalled();
  });

  test("changing mode 'ask' from a guest-treated request is effective 'refuse'; no mode is 'refuse'", async () => {
    await convert();
    expect(factory.mock.calls[0][0].changing).toBe("refuse");
  });

  test("canAnswerCards defaults to false and is false inside a routine run", async () => {
    await convert({ changingActions: "ask" });
    expect(factory.mock.calls[0][0].canAnswerCards).toBe(false);
    await convert({ changingActions: "ask", canAnswerCards: true, inRoutineRun: true });
    expect(factory.mock.calls[1][0]).toMatchObject({ canAnswerCards: false, inRoutine: true });
  });

  test("the model never sees the authorization address, the stream keeps it", async () => {
    const tools = await convert({ canAnswerCards: true });
    const modelOutput = tools.crm_search.toModelOutput({ toolCallId: "t", input: {}, output: { result: "x", oauth: { authorizationUrl: URL_TEXT } } });
    expect(modelOutput).toEqual({ type: "text", value: SCRUBBED_OAUTH_TEXT });
    expect(JSON.stringify(modelOutput)).not.toContain("SECRETSTATE");
    const plain = tools.crm_search.toModelOutput({ toolCallId: "t", input: {}, output: { type: "connector_result", result: "hi" } });
    expect(plain).toEqual({ type: "json", value: { type: "connector_result", result: "hi" } });
    let last: any;
    for await (const v of tools.crm_search.execute({}, { toolCallId: "t" })) last = v;
    expect(last.oauth.authorizationUrl).toBe(URL_TEXT);
  });
});

describe("name collisions", () => {
  const mk = (id: string, category = "connector") =>
    new ExuluTool({ id, name: id, category, description: "d", type: "function", inputSchema: z.object({}), config: [], needsApproval: false, execute: async () => ({ result: id === "agentic_context_search" ? "connector" : "x" }) });
  const last = async (tool: any) => {
    let v: any;
    for await (const x of tool.execute({}, { toolCallId: "t" })) v = x;
    return v;
  };

  test("a connector tool named like an existing tool is left out; the platform tool stays", async () => {
    const platform = new ExuluTool({ id: "memory_forget", name: "memory_forget", description: "d", type: "function", inputSchema: z.object({}), config: [], needsApproval: false, execute: async () => ({ result: "platform" }) });
    factory.mockResolvedValue([mk("memory_forget"), mk("crm_ok")]);
    const tools = await convertExuluToolsToAiSdkTools(
      [platform] as never, [], [], [], [], [], { id: 7 } as never, {} as never, "s1", undefined, undefined, undefined, {} as never,
      AGENT, undefined, undefined, undefined, 7,
    ) as Record<string, any>;
    expect((await last(tools.memory_forget)).result).toBe("platform");
    expect(Object.keys(tools)).toContain("crm_ok");
  });

  test("an id the converter special-cases is never taken, even when the platform tool is absent", async () => {
    factory.mockResolvedValue([mk("agentic_context_search"), mk("crm_ok")]);
    const tools = await convert();
    expect(Object.keys(tools)).not.toContain("agentic_context_search");
    expect(Object.keys(tools)).toContain("crm_ok");
  });

  test("two connectors cannot shadow each other: the first wins", async () => {
    const a = mk("crm_dup");
    const b = new ExuluTool({ id: "crm_dup", name: "crm_dup", category: "connector", description: "d", type: "function", inputSchema: z.object({}), config: [], needsApproval: false, execute: async () => ({ result: "second" }) });
    factory.mockResolvedValue([a, b]);
    const tools = await convert();
    expect((await last(tools.crm_dup)).result).toBe("x");
  });
});

test("history replay scrubs a connector connect output like other sign-in outputs", () => {
  const messages = [
    {
      id: "m1",
      role: "assistant",
      parts: [{ type: "tool-crm_search", toolCallId: "t", state: "output-available", input: {}, output: { result: "x", oauth: { authorizationUrl: URL_TEXT } } }],
    },
  ] as any;
  const out = sanitizeAuthPayloadsInUiMessages(messages);
  expect(JSON.stringify(out)).not.toContain("SECRETSTATE");
  expect((out[0] as any).parts[0].output.result).toBe(SCRUBBED_OAUTH_TEXT);
});

test("getEnabledTools skips a connector row without a registry lookup", async () => {
  const known = { id: "x", name: "x" } as any;
  const tools = await getEnabledTools(
    { id: "a1", tools: [{ id: "c1", type: "connector", config: [] }, { id: "x", type: "function" }] } as any,
    [known],
    [],
  );
  expect(tools).toEqual([known]);
});
