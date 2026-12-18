import { GuardedFetchError } from "@SRC/exulu/net/guarded-fetch";
import { approvedFetch } from "./guarded";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 20;
const MESSAGE_CAP = 200;
const TIMEOUT_MESSAGE = "The page took too long to respond.";

export class McpCallError extends Error {
  kind: "unauthorized" | "forbidden" | "http" | "protocol" | "timeout";
  status?: number;
  constructor(kind: McpCallError["kind"], message: string, status?: number) {
    super(message);
    this.name = "McpCallError";
    this.kind = kind;
    this.status = status;
  }
}

export type McpTool = { name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean } };
export type McpToolResult = { text: string; isError: boolean; droppedParts: number };
export type McpClient = {
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
};

type Frame = { id?: number | string | null; result?: any; error?: { message?: unknown } };

/** Every JSON-RPC frame in an answer, whether plain JSON or text/event-stream. */
const parseFrames = (body: string, contentType: string): Frame[] => {
  const frames: Frame[] = [];
  const push = (raw: string) => {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) frames.push(...parsed);
      else if (parsed && typeof parsed === "object") frames.push(parsed);
    } catch {
      /* a partial or malformed frame is skipped */
    }
  };
  if (contentType.includes("text/event-stream")) {
    let data: string[] = [];
    for (const line of body.split(/\r?\n/)) {
      if (line.startsWith("data:")) data.push(line.slice(5).trim());
      else if (line.trim() === "" && data.length) {
        push(data.join("\n"));
        data = [];
      }
    }
    if (data.length) push(data.join("\n"));
  } else if (body.trim()) {
    push(body);
  }
  return frames;
};

export const createMcpClient = (deps: {
  db: any;
  url: string;
  accessToken: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof approvedFetch;
}): McpClient => {
  const fetchImpl = deps.fetchImpl ?? approvedFetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let sessionId: string | null = null;
  let nextId = 1;
  let ready: Promise<void> | null = null;

  const post = async (payload: Record<string, unknown>) => {
    let res;
    try {
      res = await fetchImpl(deps.db, deps.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${deps.accessToken}`,
          "mcp-protocol-version": MCP_PROTOCOL_VERSION,
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: JSON.stringify(payload),
        timeoutMs,
        signal: deps.signal,
        maxBytes: MAX_BYTES,
      });
    } catch (error) {
      if (error instanceof GuardedFetchError && error.message === TIMEOUT_MESSAGE) {
        throw new McpCallError("timeout", "The connector did not answer in time.");
      }
      throw error;
    }
    const sid = res.headers["mcp-session-id"];
    if (sid) sessionId = sid;
    if (res.status === 401) throw new McpCallError("unauthorized", "The connector rejected the sign-in (401).", 401);
    if (res.status === 403) throw new McpCallError("forbidden", "The connector says this account may not do this (403).", 403);
    return res;
  };

  const request = async (method: string, params: Record<string, unknown>): Promise<any> => {
    const id = nextId++;
    const res = await post({ jsonrpc: "2.0", id, method, params });
    if (res.status < 200 || res.status >= 300) throw new McpCallError("http", `The connector answered with HTTP ${res.status}.`, res.status);
    if (res.truncated) throw new McpCallError("protocol", "The connector's answer was too large.");
    const frames = parseFrames(res.body.toString("utf8"), res.contentType ?? "");
    const answer = frames.find((f) => f.id === id && (f.error !== undefined || f.result !== undefined));
    if (!answer) throw new McpCallError("protocol", "The connector sent no usable answer.");
    if (answer.error) {
      const message = typeof answer.error.message === "string" ? answer.error.message.slice(0, MESSAGE_CAP) : "no message";
      throw new McpCallError("protocol", `The connector reported an error: ${message}`);
    }
    return answer.result;
  };

  const initialize = async () => {
    await request("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "exulu-connector", version: "1" } });
    const res = await post({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    if (res.status < 200 || res.status >= 300) throw new McpCallError("http", `The connector answered with HTTP ${res.status}.`, res.status);
  };
  const ensureReady = () => {
    ready ??= initialize().catch((error) => {
      ready = null;
      throw error;
    });
    return ready;
  };

  return {
    async listTools() {
      await ensureReady();
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = await request("tools/list", cursor ? { cursor } : {});
        tools.push(...((Array.isArray(result?.tools) ? result.tools : []) as McpTool[]));
        cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
        if (!cursor) break;
      }
      return tools;
    },
    async callTool(name, args) {
      await ensureReady();
      const result = await request("tools/call", { name, arguments: args });
      const parts: Array<{ type?: string; text?: unknown }> = Array.isArray(result?.content) ? result.content : [];
      const textParts = parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text as string);
      const text = result?.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : textParts.join("\n");
      return { text, isError: result?.isError === true, droppedParts: parts.length - textParts.length };
    },
  };
};
