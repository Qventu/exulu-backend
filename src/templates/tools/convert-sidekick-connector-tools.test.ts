import { z } from "zod";
import { convertExuluToolsToAiSdkTools } from "./convert-exulu-tools-to-ai-sdk-tools";
import { createSidekickConnectorTools } from "@EE/sidekick/connector-tools";
import { ExuluTool } from "@SRC/exulu/tool";
import { SCRUBBED_OAUTH_TEXT } from "@SRC/exulu/auth/scrub-text";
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
jest.mock("@SRC/exulu/app/singleton", () => ({ exuluApp: { get: jest.fn() } }));


const ADDRESS = "https://auth.example.com/authorize?state=SECRETSTATE";
const user = { id: 7, super_admin: true, role: { id: "r", name: "editor" } } as any;

const convert = async () => {
  const sidekick = createSidekickConnectorTools({ user });
  return (await convertExuluToolsToAiSdkTools(
    sidekick as never, [], [], sidekick as never, [], [], user as never, {} as never, "s1", undefined, undefined, undefined, {} as never,
    { id: "a1", name: "A", tools: [] } as never, undefined, undefined, undefined, 7,
  )) as Record<string, any>;
};
const modelValue = (tool: any, output: unknown) => tool.toModelOutput({ toolCallId: "c1", input: {}, output });

describe("the Sidekick connector tools through the converter", () => {
  beforeEach(() => {
    (postgresClient as jest.Mock).mockResolvedValue({ db: {} });
  });

  test.each(["sidekick_connector_tools", "sidekick_connector_test"])("%s has a toModelOutput", async (id) => {
    const tools = await convert();
    expect(typeof tools[id]?.toModelOutput).toBe("function");
  });

  test("a stored list keeps tool names and fingerprints for the model and never the sign-in address", async () => {
    const tools = await convert();
    const out = modelValue(tools.sidekick_connector_tools, {
      type: "sidekick_connector_tools",
      source: "stored",
      tools: [{ name: "find_contact", fingerprint: "fp-abc" }],
      result: "1 tool",
      oauth: { authorizationUrl: ADDRESS },
    });
    const text = JSON.stringify(out);
    expect(text).toContain("find_contact");
    expect(text).toContain("fp-abc");
    expect(text).not.toContain(ADDRESS);
    expect(text).not.toContain("SECRETSTATE");
  });

  test.each(["sidekick_connector_tools", "sidekick_connector_test"])("the bare Connect output of %s becomes the scrub text", async (id) => {
    const tools = await convert();
    const out = modelValue(tools[id], { result: "not connected", oauth: { authorizationUrl: ADDRESS } });
    expect(out).toEqual({ type: "text", value: SCRUBBED_OAUTH_TEXT });
    expect(JSON.stringify(out)).not.toContain("SECRETSTATE");
  });
});
