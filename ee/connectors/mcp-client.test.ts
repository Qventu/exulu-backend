import { createMcpClient, McpCallError, MCP_PROTOCOL_VERSION } from "./mcp-client";
import { HostNotApprovedError } from "./guarded";
import { GuardedFetchError } from "@SRC/exulu/net/guarded-fetch";

const TOKEN = "tok-SECRET-123";
type Sent = { url: string; opts: any; body: any };
type Reply = { status?: number; json?: unknown; sse?: string; headers?: Record<string, string>; truncated?: boolean; raw?: string };

const scripted = (replies: Reply[]) => {
  const sent: Sent[] = [];
  const fetchImpl = (async (_db: any, url: string, opts: any) => {
    sent.push({ url, opts, body: JSON.parse(opts.body) });
    const r = replies.shift();
    if (!r) throw new Error("no reply scripted");
    const text = r.raw ?? (r.sse !== undefined ? r.sse : r.json !== undefined ? JSON.stringify(r.json) : "");
    return {
      finalUrl: url,
      status: r.status ?? 200,
      contentType: r.sse !== undefined ? "text/event-stream" : "application/json",
      body: Buffer.from(text, "utf8"),
      truncated: r.truncated ?? false,
      headers: r.headers ?? {},
    };
  }) as any;
  return { sent, fetchImpl };
};
const rpc = (id: number, result: unknown) => ({ jsonrpc: "2.0", id, result });
const init = (sid?: string): Reply => ({ json: rpc(1, { protocolVersion: MCP_PROTOCOL_VERSION }), headers: sid ? { "mcp-session-id": sid } : {} });
const accepted: Reply = { status: 202 };
const make = (replies: Reply[], extra: any = {}) => {
  const s = scripted(replies);
  return { ...s, client: createMcpClient({ db: {}, url: "https://mcp.example.com/mcp", accessToken: TOKEN, fetchImpl: s.fetchImpl, ...extra }) };
};

describe("mcp client", () => {
  it("initializes lazily once, lists two pages and echoes the session id", async () => {
    const { client, sent } = make([
      init("sess-1"),
      accepted,
      { json: rpc(2, { tools: [{ name: "a" }], nextCursor: "c2" }) },
      { json: rpc(3, { tools: [{ name: "b", annotations: { readOnlyHint: true } }] }) },
    ]);
    expect(sent).toHaveLength(0);
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["a", "b"]);
    expect(sent.map((s) => s.body.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list"]);
    expect(sent[0].opts.headers["mcp-session-id"]).toBeUndefined();
    for (const s of sent.slice(1)) expect(s.opts.headers["mcp-session-id"]).toBe("sess-1");
    expect(sent[3].body.params).toEqual({ cursor: "c2" });
    expect(sent[0].opts.method).toBe("POST");
    expect(sent[0].opts.maxBytes).toBe(2 * 1024 * 1024);
    expect(sent[0].opts.headers["mcp-protocol-version"]).toBe(MCP_PROTOCOL_VERSION);
  });

  it("reads the result from the second event of an event stream", async () => {
    const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\nevent: message\ndata: ${JSON.stringify(rpc(2, { tools: [{ name: "x" }] }))}\n\n`;
    const { client } = make([init(), accepted, { sse }]);
    expect((await client.listTools()).map((t) => t.name)).toEqual(["x"]);
  });

  it("maps a JSON-RPC error frame to protocol with a cut message", async () => {
    const { client } = make([init(), accepted, { json: { jsonrpc: "2.0", id: 2, error: { code: -32602, message: "x".repeat(500), data: { secret: "d" } } } }]);
    const err = await client.callTool("t", {}).catch((e) => e);
    expect(err).toBeInstanceOf(McpCallError);
    expect(err.kind).toBe("protocol");
    expect(err.message.length).toBeLessThan(300);
    expect(err.message).not.toContain("secret");
  });

  it("carries the JSON-RPC error message, cut at 200 and without the token, for the model to correct its call", async () => {
    const message = `Invalid params: "q" is required (sent with ${TOKEN}) ${"y".repeat(400)}`;
    const { client } = make([init(), accepted, { json: { jsonrpc: "2.0", id: 2, error: { code: -32602, message } } }]);
    const err = await client.callTool("t", {}).catch((e) => e);
    expect(err.rpcMessage).toBe(message.replaceAll(TOKEN, "[redacted]").slice(0, 200));
    expect(err.rpcMessage).not.toContain(TOKEN);
  });

  it("carries no answer text for HTTP-level errors", async () => {
    const a = make([{ status: 500, raw: JSON.stringify({ error: { message: "http body text" } }) }]);
    expect((await a.client.listTools().catch((e) => e)).rpcMessage).toBeUndefined();
    const b = make([init(), accepted, { json: { jsonrpc: "2.0", id: 2, error: { code: -32000 } } }]);
    expect((await b.client.callTool("t", {}).catch((e) => e)).rpcMessage).toBeUndefined();
  });

  it("maps 401 and 403", async () => {
    const a = make([{ status: 401, raw: "body-with-detail" }]);
    const e1 = await a.client.listTools().catch((e) => e);
    expect([e1.kind, e1.status]).toEqual(["unauthorized", 401]);
    const b = make([{ status: 403 }]);
    const e2 = await b.client.listTools().catch((e) => e);
    expect([e2.kind, e2.status]).toEqual(["forbidden", 403]);
    expect(e1.message).not.toContain("body-with-detail");
  });

  it("maps other statuses to http and a truncated answer to protocol", async () => {
    const a = make([{ status: 500, raw: "stack trace here" }]);
    const e1 = await a.client.listTools().catch((e) => e);
    expect([e1.kind, e1.status]).toEqual(["http", 500]);
    expect(e1.message).not.toContain("stack trace");
    const b = make([{ ...init(), truncated: true }]);
    expect((await b.client.listTools().catch((e) => e)).kind).toBe("protocol");
  });

  it("returns text plus the count of dropped non-text parts", async () => {
    const { client, sent } = make([
      init(),
      accepted,
      { json: rpc(2, { content: [{ type: "text", text: "hello" }, { type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "world" }], isError: false }) },
    ]);
    const r = await client.callTool("t", { q: 1 });
    expect(r).toEqual({ text: "hello\nworld", isError: false, droppedParts: 1 });
    expect(sent[2].body.params).toEqual({ name: "t", arguments: { q: 1 } });
  });

  it("prefers structuredContent and passes isError", async () => {
    const { client } = make([init(), accepted, { json: rpc(2, { content: [{ type: "text", text: "ignored" }], structuredContent: { a: 1 }, isError: true }) }]);
    expect(await client.callTool("t", {})).toEqual({ text: '{"a":1}', isError: true, droppedParts: 0 });
  });

  it("keeps the token in the Authorization header only", async () => {
    const { client, sent } = make([init(), accepted, { status: 500 }]);
    const err = await client.callTool("t", {}).catch((e) => e);
    for (const s of sent) {
      expect(s.opts.headers.authorization ?? s.opts.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(s.opts.body).not.toContain(TOKEN);
      expect(s.url).not.toContain(TOKEN);
    }
    expect(JSON.stringify([err.message, err.kind])).not.toContain(TOKEN);
  });

  it("maps a timeout, lets HostNotApprovedError through", async () => {
    const t = createMcpClient({ db: {}, url: "https://m.example.com", accessToken: TOKEN, fetchImpl: (async () => { throw new GuardedFetchError("The page took too long to respond."); }) as any });
    expect((await t.listTools().catch((e) => e)).kind).toBe("timeout");
    const h = new HostNotApprovedError("m.example.com");
    const c = createMcpClient({ db: {}, url: "https://m.example.com", accessToken: TOKEN, fetchImpl: (async () => { throw h; }) as any });
    expect(await c.listTools().catch((e) => e)).toBe(h);
  });

  it("keeps one overall deadline for initialize, list and call: each request gets the time that is left", async () => {
    let clock = 1_000_000;
    const s = scripted([init(), accepted, { json: rpc(2, { tools: [{ name: "a" }] }) }, { json: rpc(3, { content: [] }) }]);
    const fetchImpl = (async (db: any, url: string, opts: any) => {
      const r = await s.fetchImpl(db, url, opts);
      clock += 12_000; // every answer takes 12 seconds
      return r;
    }) as any;
    const client = createMcpClient({ db: {}, url: "https://mcp.example.com/mcp", accessToken: TOKEN, fetchImpl, now: () => clock });
    await client.listTools();
    const err = await client.callTool("a", {}).catch((e) => e);
    expect(s.sent.map((x) => x.opts.timeoutMs)).toEqual([30_000, 18_000, 6_000]);
    expect(err).toBeInstanceOf(McpCallError);
    expect(err.kind).toBe("timeout");
    expect(s.sent).toHaveLength(3); // the call itself was never sent
  });

  it("stops listing after 20 pages", async () => {
    const replies: Reply[] = [init(), accepted];
    for (let i = 0; i < 25; i++) replies.push({ json: rpc(i + 2, { tools: [{ name: `t${i}` }], nextCursor: `c${i}` }) });
    const { client } = make(replies);
    expect(await client.listTools()).toHaveLength(20);
  });
});
