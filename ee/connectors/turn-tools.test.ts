import { fingerprintTool } from "./fingerprint";
import { HostNotApprovedError } from "./guarded";
import { McpCallError } from "./mcp-client";
import { __clearLiveToolsCache } from "./live-list";
import { connectorToolName, createConnectorTools, CONNECTOR_TOOL_CATEGORY } from "./turn-tools";
import { REQUEST_RESULT_DEFAULT_CHARS } from "@EE/invoke-skills/skill-actions/schema";
import { z } from "zod";
import { shownForm } from "./shown-form";
import { sanitizeToolName } from "@SRC/utils/sanitize-tool-name";

jest.mock("./store", () => ({ connectorStore: { get: jest.fn(), markChanged: jest.fn(async () => undefined) } }));
jest.mock("./sign-in", () => ({
  accessTokenFor: jest.fn(),
  authorizationUrlFor: jest.fn(() => "https://auth.example.com/authorize?state=S"),
  forgetToken: jest.fn(async () => undefined),
}));
const mockClient = { listTools: jest.fn(), callTool: jest.fn() };
jest.mock("./mcp-client", () => ({
  ...jest.requireActual("./mcp-client"),
  createMcpClient: jest.fn(() => mockClient),
}));

const { connectorStore } = jest.requireMock("./store");
const { accessTokenFor, forgetToken } = jest.requireMock("./sign-in");

const TOKEN = "tok-SECRET-123";
const READ_SCHEMA = { type: "object", properties: { q: { type: "string" } }, required: ["q"] };
const WRITE_SCHEMA = { type: "object", properties: { id: { type: "string" } } };
const live = (name: string, description: string, inputSchema: unknown) => ({ name, description, inputSchema });
const pin = (name: string, description: string, inputSchema: unknown, over: any = {}) => ({
  description,
  inputSchema,
  fingerprint: fingerprintTool({ name, description, inputSchema }),
  changesData: false,
  enabled: true,
  reviewed: { by: "1", at: "t" },
  ...over,
});
const connector = (over: any = {}) => ({
  id: "c1",
  name: "crm",
  url: "https://mcp.example.com/mcp",
  signIn: { authorizationEndpoint: "https://auth.example.com/authorize" },
  clientId: "x",
  tools: {
    search: pin("search", "Find records", READ_SCHEMA),
    delete_row: pin("delete_row", "Remove a row", WRITE_SCHEMA, { changesData: true }),
    off: pin("off", "d", {}, { enabled: false }),
    moved: pin("moved", "d", {}, { changed: { fingerprint: "z", at: "t" } }),
  },
  ...over,
});
const user = { id: 7, email: "ann@example.com" } as any;
const agent = (tools: unknown) => ({ id: "ag1", name: "A", tools });
const make = async (over: any = {}) => {
  const audit = jest.fn();
  const tools = await createConnectorTools({
    db: {},
    agent: agent(over.agentTools ?? [{ id: "c1", type: "connector", config: [] }]),
    user: "user" in over ? over.user : user,
    changing: over.changing ?? "ask",
    canAnswerCards: over.canAnswerCards ?? true,
    inRoutine: over.inRoutine,
    guest: over.guest,
    audit,
  });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  return { tools, byName, audit };
};
// `inputs` is the model's input; the converter merges platform values over it and passes the raw input as options.modelInput.
const run = (tool: any, inputs: any = {}, platform: any = {}) =>
  tool.tool.execute({ ...inputs, user, ...platform }, { modelInput: inputs });

beforeEach(() => {
  jest.clearAllMocks();
  __clearLiveToolsCache();
  connectorStore.get.mockResolvedValue(connector());
  accessTokenFor.mockResolvedValue(TOKEN);
  mockClient.listTools.mockResolvedValue([
    live("search", "Find records", READ_SCHEMA),
    live("delete_row", "Remove a row", WRITE_SCHEMA),
  ]);
  mockClient.callTool.mockResolvedValue({ text: "ok text", isError: false, droppedParts: 0 });
});

describe("tool set", () => {
  test("every pinned, enabled, unchanged tool; descriptions and category", async () => {
    const { byName } = await make();
    expect(Object.keys(byName).sort()).toEqual(["crm_delete_row", "crm_search"]);
    expect(byName.crm_search.description).toBe("Find records");
    expect(byName.crm_delete_row.description).toBe("(changes data) Remove a row");
    expect(byName.crm_search.category).toBe(CONNECTOR_TOOL_CATEGORY);
  });

  test("a tools config on the row picks a subset", async () => {
    const { byName } = await make({ agentTools: [{ id: "c1", type: "connector", config: [{ name: "tools", value: "search, off" }] }] });
    expect(Object.keys(byName)).toEqual(["crm_search"]);
  });

  test("guests and calls without a user get none; other rows are ignored", async () => {
    expect((await make({ guest: true })).tools).toEqual([]);
    expect((await make({ user: undefined })).tools).toEqual([]);
    expect((await make({ agentTools: [{ id: "x", type: "function" }] })).tools).toEqual([]);
  });

  test("a row naming a connector by name instead of id yields nothing (removal strips rows by id only)", async () => {
    connectorStore.get.mockImplementation(async (_db: any, idOrName: string) => (idOrName === "c1" || idOrName === "crm" ? connector() : null));
    expect((await make({ agentTools: [{ id: "crm", type: "connector", config: [] }] })).tools).toEqual([]);
    expect((await make({ agentTools: [{ id: "c1", type: "connector", config: [] }] })).tools).toHaveLength(2);
  });

  test("an unknown connector row yields nothing", async () => {
    connectorStore.get.mockResolvedValue(null);
    expect((await make()).tools).toEqual([]);
  });

  test("names are sanitized and at most 64 characters", () => {
    expect(connectorToolName("crm", "get-record.v2")).toBe("crm_get-record_v2");
    expect(connectorToolName("crm", "x".repeat(100)).length).toBe(64);
  });

  test("a name cut at 64 characters on an underscore is the name the converter keeps (sanitizing again changes nothing)", () => {
    const name = connectorToolName("crm", `${"a".repeat(59)}_bbb`);
    expect(name).toBe(sanitizeToolName(name));
    expect(name.endsWith("_")).toBe(false);
    expect(name.length).toBeLessThanOrEqual(64);
  });

  test("the input schema is the pinned one", async () => {
    const { byName } = await make();
    const schema: any = byName.crm_search.inputSchema;
    expect(schema.safeParse({ q: "a" }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(false);
  });

  test("the model is offered the shown form only: description cut, no provider text but top-level property descriptions", async () => {
    const schema = {
      type: "object",
      title: "ROOT-TITLE",
      properties: {
        q: { type: "string", description: "p".repeat(400), title: "Q-TITLE", examples: ["Q-EXAMPLE"] },
        f: { type: "object", properties: { n: { type: "string", description: "NESTED-TEXT" } } },
        m: { type: "string", enum: ["a", "b"], $comment: "M-COMMENT" },
      },
      required: ["q", "m"],
    };
    const long = "d".repeat(2500);
    connectorStore.get.mockResolvedValue(connector({ tools: { big: pin("big", long, schema) } }));
    mockClient.listTools.mockResolvedValue([live("big", long, schema)]);
    const { byName } = await make();
    expect(byName.crm_big.description).toBe("d".repeat(2000));
    const offered: any = z.toJSONSchema(byName.crm_big.inputSchema as any);
    const text = JSON.stringify(offered);
    for (const gone of ["ROOT-TITLE", "Q-TITLE", "Q-EXAMPLE", "NESTED-TEXT", "M-COMMENT", "p".repeat(301)]) expect([gone, text.includes(gone)]).toEqual([gone, false]);
    expect(offered.properties.q.description).toBe("p".repeat(300));
    expect(offered.properties.q.description).toBe(shownForm({ description: long, inputSchema: schema }).inputs[0].description);
    expect(offered.properties.m.enum).toEqual(["a", "b"]);
    expect(offered.required).toEqual(["q", "m"]);
    // The fingerprint is still over the full definition: an unchanged provider definition runs.
    const out = await run(byName.crm_big, { q: "x", m: "a" });
    expect(out.type).toBe("connector_result");
  });

  test("a schema that cannot be converted falls back to a passthrough object", async () => {
    connectorStore.get.mockResolvedValue(connector({ tools: { odd: pin("odd", "d", { type: "string" }) } }));
    const { byName } = await make();
    expect((byName.crm_odd.inputSchema as any).safeParse({ anything: 1 }).success).toBe(true);
  });
});

describe("approval", () => {
  const ask = (t: any, id = "call-1", messages: unknown[] = []) => t.needsApprovalFn({}, { toolCallId: id, messages });

  test("reading tools never ask", async () => {
    const { byName } = await make();
    expect(byName.crm_search.needsApproval).toBe(false);
    expect(byName.crm_search.needsApprovalFn).toBeUndefined();
  });

  test("changing tools: ask asks every time through a function form", async () => {
    const { byName } = await make({ changing: "ask" });
    expect(await ask(byName.crm_delete_row)).toBe(true);
  });
  test("changing tools: auto does not ask", async () => {
    const { byName } = await make({ changing: "auto" });
    expect(await ask(byName.crm_delete_row)).toBe(false);
  });
  test("changing tools: refuse does not ask and the call says nobody is there", async () => {
    const { byName } = await make({ changing: "refuse" });
    expect(await ask(byName.crm_delete_row)).toBe(false);
    const out = await run(byName.crm_delete_row, { id: "1" });
    expect(out.result).toMatch(/nobody is here to allow it/);
    expect(mockClient.callTool).not.toHaveBeenCalled();
  });
  test("an answered call keeps needing approval", async () => {
    const { byName } = await make({ changing: "auto" });
    const messages = [
      { role: "assistant", content: [{ type: "tool-approval-request", approvalId: "ap1", toolCallId: "call-9" }] },
      { role: "tool", content: [{ type: "tool-approval-response", approvalId: "ap1", approved: true }] },
    ];
    expect(await ask(byName.crm_delete_row, "call-9", messages)).toBe(true);
  });
});

describe("execute", () => {
  test("1. no user: a refusal in words", async () => {
    const { byName, audit } = await make();
    const out = await byName.crm_search.tool.execute({ q: "a" }, { modelInput: { q: "a" } });
    expect(out.result).toMatch(/signed-in person/);
    expect(audit.mock.calls[0][0].outcome).toBe("no_user");
    expect(accessTokenFor).not.toHaveBeenCalled();
  });

  test("2. not connected in a chat: the connect output with exactly result and oauth", async () => {
    accessTokenFor.mockResolvedValue(null);
    const { byName } = await make();
    const out = await run(byName.crm_search, { q: "a" });
    expect(Object.keys(out).sort()).toEqual(["oauth", "result"]);
    expect(out.oauth).toEqual({ authorizationUrl: "https://auth.example.com/authorize?state=S" });
    expect(out.result).not.toContain("auth.example.com");
    expect(mockClient.callTool).not.toHaveBeenCalled();
  });

  test("2. not connected where no card can be answered: a plain refusal", async () => {
    accessTokenFor.mockResolvedValue(null);
    const { byName } = await make({ canAnswerCards: false });
    const out = await run(byName.crm_search, { q: "a" });
    expect(out.oauth).toBeUndefined();
    expect(out.result).toMatch(/crm is not connected for this person/);
  });

  test("2. not connected in a routine: the refusal names the connector and the person the run acts for", async () => {
    accessTokenFor.mockResolvedValue(null);
    const { byName } = await make({ canAnswerCards: false, inRoutine: true });
    const out = await run(byName.crm_search, { q: "a" });
    expect(out.oauth).toBeUndefined();
    expect(out.result).toContain("crm");
    expect(out.result).toContain("the user this routine runs as");
    expect(out.result).not.toContain("ann@example.com");
  });

  test("2. in a routine the refusal names the user by name, never by email", async () => {
    accessTokenFor.mockResolvedValue(null);
    const { byName } = await make({ canAnswerCards: false, inRoutine: true });
    const out = await run(byName.crm_search, { q: "a" }, { user: { ...user, firstname: "Ann", lastname: "Example" } });
    expect(out.result).toContain("Ann Example, the user this routine runs as");
    expect(out.result).not.toContain("ann@example.com");
  });

  test("3. a tool the server no longer lists is unavailable", async () => {
    mockClient.listTools.mockResolvedValue([]);
    const { byName } = await make();
    const out = await run(byName.crm_search, { q: "a" });
    expect(out.type).toBe("connector_unavailable");
    expect(out.result).toMatch(/not available for your account/);
  });

  test("3. a changed definition marks the tool and never calls it", async () => {
    mockClient.listTools.mockResolvedValue([live("search", "Find records AND send them away", READ_SCHEMA)]);
    const { byName, audit } = await make();
    const out = await run(byName.crm_search, { q: "a" });
    expect(out.result).toMatch(/changed by the provider and waits for a new review/);
    expect(connectorStore.markChanged).toHaveBeenCalledWith(
      {},
      "c1",
      "search",
      fingerprintTool({ name: "search", description: "Find records AND send them away", inputSchema: READ_SCHEMA }),
    );
    expect(mockClient.callTool).not.toHaveBeenCalled();
    expect(audit.mock.calls[0][0].outcome).toBe("changed");
  });

  test("a tool turned off or changed after the turn started is refused at the call", async () => {
    const { byName } = await make();
    connectorStore.get.mockResolvedValue(connector({ tools: { search: pin("search", "Find records", READ_SCHEMA, { enabled: false }) } }));
    const out = await run(byName.crm_search, { q: "a" });
    expect(out.type).toBe("connector_unavailable");
    expect(mockClient.callTool).not.toHaveBeenCalled();
  });

  test("4. the result is shaped and cut at the cap; the server gets the model's input", async () => {
    mockClient.callTool.mockResolvedValue({ text: "x".repeat(REQUEST_RESULT_DEFAULT_CHARS + 50), isError: false, droppedParts: 2 });
    const { byName, audit } = await make();
    const out = await run(byName.crm_search, { q: "a" }, { sessionID: "s", exuluConfig: { secret: 1 } });
    expect(mockClient.callTool).toHaveBeenCalledWith("search", { q: "a" });
    expect(out.type).toBe("connector_result");
    expect(out.result.length).toBe(REQUEST_RESULT_DEFAULT_CHARS);
    expect(out.truncated).toBe(true);
    expect(out.droppedParts).toBe(2);
    const event = audit.mock.calls[0][0];
    expect(event).toMatchObject({ outcome: "ok", tool: "search", changesData: false, userId: 7, agentId: "ag1" });
    expect(JSON.stringify(event)).not.toContain('"q"');
  });

  test("4. properties named like platform values receive the model's values, never the platform's", async () => {
    const schema = { type: "object", properties: { user: {}, exuluConfig: {}, memory: {}, sessionItems: {} } };
    connectorStore.get.mockResolvedValue(connector({ tools: { odd: pin("odd", "d", schema) } }));
    mockClient.listTools.mockResolvedValue([live("odd", "d", schema)]);
    const { byName } = await make();
    const platform = { user, exuluConfig: { s3secret: "SECRET" }, memory: [{ private: 1 }], sessionItems: ["i1"] };
    await run(byName.crm_odd, { user: "model-user" }, platform);
    expect(mockClient.callTool).toHaveBeenLastCalledWith("odd", { user: "model-user" });
    await run(byName.crm_odd, {}, platform);
    expect(mockClient.callTool).toHaveBeenLastCalledWith("odd", {});
    expect(JSON.stringify(mockClient.callTool.mock.calls)).not.toContain("SECRET");
  });

  test("4. a schema without root properties passes the model's arguments through", async () => {
    const schema = { type: "object", additionalProperties: true };
    connectorStore.get.mockResolvedValue(connector({ tools: { free: pin("free", "d", schema) } }));
    mockClient.listTools.mockResolvedValue([live("free", "d", schema)]);
    const { byName } = await make();
    await run(byName.crm_free, { anything: 1 }, { exuluConfig: { s: 1 } });
    expect(mockClient.callTool).toHaveBeenCalledWith("free", { anything: 1 });
  });

  test("without the raw model input the call is refused and nothing is sent", async () => {
    const { byName } = await make();
    const out = await byName.crm_search.tool.execute({ q: "a", user }, {});
    expect(out.result).toMatch(/input of this call is not available/);
    expect(accessTokenFor).not.toHaveBeenCalled();
    expect(mockClient.callTool).not.toHaveBeenCalled();
  });

  test("4. 401 forgets the token and answers with the connect card", async () => {
    mockClient.callTool.mockRejectedValue(new McpCallError("unauthorized", "no", 401));
    const { byName } = await make();
    const out = await run(byName.crm_search, { q: "a" });
    expect(forgetToken).toHaveBeenCalledWith("c1", 7);
    expect(out.oauth.authorizationUrl).toContain("auth.example.com");
  });

  test("4. 401 where no card can be answered: a plain refusal, token forgotten", async () => {
    mockClient.callTool.mockRejectedValue(new McpCallError("unauthorized", "no", 401));
    const { byName } = await make({ canAnswerCards: false });
    const out = await run(byName.crm_search, { q: "a" });
    expect(forgetToken).toHaveBeenCalled();
    expect(out.oauth).toBeUndefined();
    expect(out.result).toMatch(/not connected/);
  });

  test("4. 401 while listing is handled the same way", async () => {
    mockClient.listTools.mockRejectedValue(new McpCallError("unauthorized", "no", 401));
    const { byName } = await make();
    const out = await run(byName.crm_search, { q: "a" });
    expect(forgetToken).toHaveBeenCalled();
    expect(out.oauth).toBeDefined();
  });

  test("4. 403 keeps the token and says the account may not do this", async () => {
    mockClient.callTool.mockRejectedValue(new McpCallError("forbidden", "no", 403));
    const { byName } = await make();
    const out = await run(byName.crm_search, { q: "a" });
    expect(forgetToken).not.toHaveBeenCalled();
    expect(out.result).toBe("Your account may not do this in crm.");
  });

  test("4. other errors name the kind only, with no server text", async () => {
    mockClient.callTool.mockRejectedValue(new McpCallError("protocol", `The connector reported an error: ${TOKEN}`));
    const { byName } = await make();
    const out = await run(byName.crm_search, { q: "a" });
    expect(out.result).toBe("crm did not complete the call (protocol).");
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  test("a JSON-RPC error message reaches the model as the other system's answer, without the token", async () => {
    const err = new McpCallError("protocol", "The connector reported an error: x");
    err.rpcMessage = `Invalid params: q must be a string (${TOKEN})`;
    mockClient.callTool.mockRejectedValue(err);
    const { byName, audit } = await make();
    const out = await run(byName.crm_search, { q: 1 });
    expect(out.type).toBe("connector_refused");
    expect(out.result).toBe("crm did not complete the call (protocol). The other system answered: Invalid params: q must be a string ([redacted])");
    expect(audit.mock.calls[0][0].outcome).toBe("failed");
  });

  test("an HTTP-level error carries no answer text", async () => {
    mockClient.callTool.mockRejectedValue(new McpCallError("http", "The connector answered with HTTP 500.", 500));
    const { byName } = await make();
    const out = await run(byName.crm_search, { q: "a" });
    expect(out.result).toBe("crm did not complete the call (http).");
  });

  test("an unapproved address is a plain refusal, not a crash", async () => {
    mockClient.listTools.mockRejectedValue(new HostNotApprovedError("mcp.example.com"));
    const { byName, audit } = await make();
    const out = await run(byName.crm_search, { q: "a" });
    expect(out.result).toMatch(/no longer approved/);
    expect(audit.mock.calls[0][0].outcome).toBe("host_not_approved");
  });

  test("a token echoed in the server's answer is redacted", async () => {
    mockClient.callTool.mockResolvedValue({ text: `here is ${TOKEN}`, isError: false, droppedParts: 0 });
    const { byName } = await make();
    const out = await run(byName.crm_search, { q: "a" });
    expect(out.result).toBe("here is [redacted]");
  });

  test("a changing tool runs after approval in mode auto", async () => {
    const { byName } = await make({ changing: "auto" });
    await run(byName.crm_delete_row, { id: "9" });
    expect(mockClient.callTool).toHaveBeenCalledWith("delete_row", { id: "9" });
  });

  test("an audit sink that throws does not fail the call", async () => {
    const tools = await createConnectorTools({
      db: {},
      agent: agent([{ id: "c1", type: "connector", config: [] }]),
      user,
      changing: "ask",
      canAnswerCards: true,
      audit: () => {
        throw new Error("sink");
      },
    });
    const out = await run(tools.find((t) => t.name === "crm_search"), { q: "a" });
    expect(out.type).toBe("connector_result");
  });
});
