import { createMcpClient, type McpClient, type McpTool } from "./mcp-client";
import type { Connector } from "./types";

const TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 500;
const cache = new Map<string, { at: number; tools: McpTool[] }>();

export const __clearLiveToolsCache = (): void => cache.clear();

/** Drops the cached list of (connector, person): after a sign-in or sign-out the next call lists with the new account. */
export const forgetLiveTools = (connectorId: string, userId: number): void => {
  const prefix = `${connectorId}:${userId}:`;
  for (const key of [...cache.keys()]) if (key.startsWith(prefix)) cache.delete(key);
};

/** The server's tools for (connector, user), cached 10 minutes in process. Failures are never cached. */
export const liveTools = async (deps: {
  db: any;
  connector: Connector;
  userId: number;
  accessToken: string;
  now?: () => number;
  client?: McpClient;
}): Promise<McpTool[]> => {
  const now = deps.now ?? Date.now;
  const key = `${deps.connector.id}:${deps.userId}:${deps.connector.url}`;
  const hit = cache.get(key);
  if (hit && now() - hit.at < TTL_MS) return hit.tools;
  const client = deps.client ?? createMcpClient({ db: deps.db, url: deps.connector.url, accessToken: deps.accessToken });
  const tools = await client.listTools();
  if (cache.size >= MAX_ENTRIES && !cache.has(key)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { at: now(), tools });
  return tools;
};
