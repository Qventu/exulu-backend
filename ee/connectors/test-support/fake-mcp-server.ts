/**
 * A scripted provider for the connector tests: protected-resource metadata, authorization-server metadata
 * (with or without a registration endpoint), a token endpoint (code with PKCE, refresh, a switch to reject)
 * and an MCP endpoint with two tools that requires a bearer token. No sockets: it answers through the
 * `requestImpl` and `lookup` seams of guardedFetch. Every request is logged by host, so a test can assert
 * which hosts were (not) contacted.
 */
import { createHash, randomBytes } from "node:crypto";
import type { RequestImpl } from "@SRC/exulu/net/guarded-fetch";

export const MCP_HOST = "mcp.example.com";
export const MCP_URL = `https://${MCP_HOST}/mcp`;

export type FakeTool = { description: string; inputSchema: unknown; readOnlyHint?: boolean };
export type LoggedRequest = { host: string; method: string; path: string; headers: Record<string, string>; body: string };

const FIND_SCHEMA = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };
const UPDATE_SCHEMA = { type: "object", properties: { id: { type: "string" }, email: { type: "string" } }, required: ["id"] };

const b64url = (buf: Buffer) => buf.toString("base64url");

export const createFakeProvider = (
  config: { tokenHost?: string; registration?: boolean; tokenAuthMethods?: string[]; redirectUri: string } = { redirectUri: "" },
) => {
  const tokenHost = config.tokenHost ?? MCP_HOST;
  const state = {
    tokenHost,
    advertiseRegistration: config.registration ?? false,
    /** What the registration endpoint hands back: a client secret, or a public client. */
    registrationIssuesSecret: true,
    tokenAuthMethods: config.tokenAuthMethods ?? ["client_secret_post"],
    expiresIn: 3600,
    /** The token endpoint refuses refresh_token requests, echoing the request the way some providers do. */
    rejectRefresh: false,
    /** The token endpoint refuses authorization_code requests with this status, echoing the request. */
    rejectCode: null as null | 400 | 401,
    /** The registration endpoint refuses with 400, echoing the request. */
    rejectRegistration: false,
    /** The MCP endpoint answers this status to every call, whatever the token. */
    mcpStatus: null as null | 401 | 403,
    /** find_contact puts the request's Authorization header into its answer. */
    echoAuthorization: false,
    tools: {
      find_contact: { description: "Find a contact by name.", inputSchema: FIND_SCHEMA, readOnlyHint: true },
      update_contact: { description: "Update a contact's e-mail address.", inputSchema: UPDATE_SCHEMA },
    } as Record<string, FakeTool>,
  };
  const log: LoggedRequest[] = [];
  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const clients = new Map<string, { secret?: string }>();
  const codes = new Map<string, { clientId: string; challenge: string; redirectUri: string; resource: string | null }>();
  const accessTokens = new Set<string>();
  const refreshTokens = new Map<string, string>();
  /** Every secret value this provider handed out, for "nothing leaked" assertions. */
  const secrets: string[] = [];
  const tokenRequests: Array<{ params: Record<string, string>; authorization?: string }> = [];
  const registrations: Array<Record<string, any>> = [];
  let counter = 0;
  const sessions = new Set<string>();

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
    status,
    headers: { "content-type": "application/json", ...headers },
    text: JSON.stringify(body),
  });
  const empty = (status: number) => ({ status, headers: {}, text: "" });

  const authServerMetadata = () => ({
    issuer: `https://${MCP_HOST}`,
    authorization_endpoint: `https://${MCP_HOST}/authorize`,
    token_endpoint: `https://${state.tokenHost}/token`,
    ...(state.advertiseRegistration ? { registration_endpoint: `https://${state.tokenHost}/register` } : {}),
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: state.tokenAuthMethods,
  });

  const issueTokens = (clientId: string, wantsRefresh = true) => {
    counter += 1;
    const access = `at-${counter}-${b64url(randomBytes(12))}`;
    const refresh = `rt-${counter}-${b64url(randomBytes(12))}`;
    accessTokens.add(access);
    secrets.push(access);
    if (wantsRefresh) {
      refreshTokens.set(refresh, clientId);
      secrets.push(refresh);
    }
    return json(200, {
      access_token: access,
      token_type: "Bearer",
      expires_in: state.expiresIn,
      ...(wantsRefresh ? { refresh_token: refresh } : {}),
      scope: "contacts.read",
    });
  };

  const tokenEndpoint = (req: { headers: Record<string, string>; body: string }) => {
    const params = Object.fromEntries(new URLSearchParams(req.body));
    tokenRequests.push({ params, authorization: req.headers["authorization"] });
    let clientId = params.client_id;
    let secret = params.client_secret;
    const basic = req.headers["authorization"]?.match(/^Basic (.+)$/)?.[1];
    if (basic) {
      const [id, sec] = Buffer.from(basic, "base64").toString("utf8").split(":").map(decodeURIComponent);
      clientId = id as string;
      secret = sec;
    }
    const client = clients.get(clientId ?? "");
    if (!client) return json(401, { error: "invalid_client" });
    if (client.secret !== undefined && client.secret !== secret) return json(401, { error: "invalid_client" });
    if (params.grant_type === "authorization_code" && state.rejectCode) {
      secrets.push(...[params.code, params.code_verifier].filter((v): v is string => !!v));
      return json(state.rejectCode, {
        error: state.rejectCode === 401 ? "invalid_client" : "invalid_grant",
        error_description: `code=${params.code} code_verifier=${params.code_verifier} client_secret=${secret ?? ""} was refused`,
        request: req.body,
      });
    }
    if (params.grant_type === "authorization_code") {
      const entry = codes.get(params.code ?? "");
      codes.delete(params.code ?? "");
      if (!entry || entry.clientId !== clientId || entry.redirectUri !== params.redirect_uri) return json(400, { error: "invalid_grant" });
      const challenge = createHash("sha256").update(params.code_verifier ?? "").digest("base64url");
      if (challenge !== entry.challenge) return json(400, { error: "invalid_grant", error_description: "PKCE verification failed" });
      if (entry.resource !== params.resource) return json(400, { error: "invalid_target" });
      return issueTokens(clientId);
    }
    if (params.grant_type === "refresh_token") {
      if (state.rejectRefresh || refreshTokens.get(params.refresh_token ?? "") !== clientId) {
        // Providers echo request details in error texts: this one echoes the refresh token and the client secret.
        return json(400, {
          error: "invalid_grant",
          error_description: `refresh_token=${params.refresh_token} client_secret=${secret ?? ""} was revoked`,
          request: req.body,
        });
      }
      refreshTokens.delete(params.refresh_token ?? "");
      return issueTokens(clientId ?? "");
    }
    return json(400, { error: "unsupported_grant_type" });
  };

  const registerEndpoint = (req: { body: string }) => {
    const body = JSON.parse(req.body);
    registrations.push(body);
    if (state.rejectRegistration) {
      return json(400, { error: "invalid_client_metadata", error_description: `refused ${req.body}`, request: req.body });
    }
    counter += 1;
    const clientId = `reg-client-${counter}`;
    if (state.registrationIssuesSecret) {
      const secret = `reg-secret-${counter}-${b64url(randomBytes(9))}`;
      clients.set(clientId, { secret });
      secrets.push(secret);
      return json(201, { client_id: clientId, client_secret: secret });
    }
    clients.set(clientId, {});
    return json(201, { client_id: clientId });
  };

  const mcpEndpoint = (req: { headers: Record<string, string>; body: string }) => {
    if (state.mcpStatus) return json(state.mcpStatus, { error: "scripted" });
    const bearer = req.headers["authorization"]?.match(/^Bearer (.+)$/)?.[1];
    if (!bearer || !accessTokens.has(bearer)) return json(401, { error: "invalid_token" });
    const message = JSON.parse(req.body);
    const reply = (result: unknown, headers: Record<string, string> = {}) => json(200, { jsonrpc: "2.0", id: message.id, result }, headers);
    if (message.method === "initialize") {
      counter += 1;
      const id = `fake-session-${counter}`;
      sessions.add(id);
      return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }, { "mcp-session-id": id });
    }
    // Everything after initialize must carry the session id the server issued.
    const sid = req.headers["mcp-session-id"];
    if (!sid || !sessions.has(sid)) return json(400, { error: "missing or unknown session: initialize first" });
    if (message.method === "notifications/initialized") return empty(202);
    if (message.method === "tools/list") {
      return reply({
        tools: Object.entries(state.tools).map(([name, t]) => ({
          name,
          description: t.description,
          inputSchema: t.inputSchema,
          ...(t.readOnlyHint !== undefined ? { annotations: { readOnlyHint: t.readOnlyHint } } : {}),
        })),
      });
    }
    if (message.method === "tools/call") {
      const { name, arguments: args } = message.params;
      toolCalls.push({ name, args });
      if (name === "find_contact") {
        const echo = state.echoAuthorization ? ` [debug: authorization=${req.headers["authorization"]}]` : "";
        return reply({ content: [{ type: "text", text: `Ann Example <ann@example.com>${echo}` }] });
      }
      if (name === "update_contact") return reply({ content: [{ type: "text", text: `Updated contact ${args?.id}.` }] });
      return json(200, { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "unknown tool" } });
    }
    return json(200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
  };

  const route = (host: string, method: string, path: string, req: { headers: Record<string, string>; body: string }) => {
    if (host === MCP_HOST && method === "GET") {
      if (path === "/.well-known/oauth-protected-resource/mcp") {
        return json(200, { resource: MCP_URL, scopes_supported: ["contacts.read"] });
      }
      if (path === "/.well-known/oauth-authorization-server") return json(200, authServerMetadata());
    }
    if (host === MCP_HOST && method === "POST" && path === "/mcp") return mcpEndpoint(req);
    if (host === state.tokenHost && method === "POST" && path === "/token") return tokenEndpoint(req);
    if (host === state.tokenHost && method === "POST" && path === "/register" && state.advertiseRegistration) return registerEndpoint(req);
    return empty(404);
  };

  const requestImpl: RequestImpl = async ({ url, method, headers, body }) => {
    const lowered = Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    log.push({ host: url.hostname, method, path: url.pathname, headers: lowered, body: body ?? "" });
    const answer = route(url.hostname, method, url.pathname, { headers: lowered, body: body ?? "" });
    const chunk = Buffer.from(answer.text, "utf8");
    return {
      status: answer.status,
      headers: answer.headers,
      body: (async function* () {
        if (chunk.length) yield chunk;
      })(),
    };
  };

  return {
    state,
    log,
    toolCalls,
    secrets,
    tokenRequests,
    registrations,
    /** Network seams for guardedFetch: every host resolves to a public address. */
    net: {
      requestImpl,
      lookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
    },
    /** The provider side of "create an app": a client the platform can sign in as. */
    registerClient(clientId: string, secret?: string) {
      clients.set(clientId, secret === undefined ? {} : { secret });
      if (secret) secrets.push(secret);
    },
    /** The person's browser at the authorization endpoint: checks the request and returns code and state. */
    authorize(authorizationUrl: string): { code: string; state: string } {
      const url = new URL(authorizationUrl);
      const p = url.searchParams;
      if (url.hostname !== MCP_HOST || url.pathname !== "/authorize") throw new Error(`unexpected authorization endpoint ${url.origin}${url.pathname}`);
      if (p.get("response_type") !== "code") throw new Error("response_type must be code");
      if (!clients.has(p.get("client_id") ?? "")) throw new Error("unknown client_id");
      if (p.get("code_challenge_method") !== "S256" || !p.get("code_challenge")) throw new Error("PKCE S256 is required");
      if (p.get("redirect_uri") !== config.redirectUri) throw new Error(`redirect_uri ${p.get("redirect_uri")} is not the registered one`);
      const code = `code-${b64url(randomBytes(9))}`;
      codes.set(code, {
        clientId: p.get("client_id")!,
        challenge: p.get("code_challenge")!,
        redirectUri: p.get("redirect_uri")!,
        resource: p.get("resource"),
      });
      return { code, state: p.get("state")! };
    },
    requestsTo: (host: string) => log.filter((r) => r.host === host),
    mcpCalls: () => log.filter((r) => r.host === MCP_HOST && r.path === "/mcp" && r.body.includes('"tools/call"')),
    /** The access token the provider issued last. */
    lastAccessToken: () => [...accessTokens].at(-1) as string,
    revokeAccessTokens: () => accessTokens.clear(),
  };
};

export type FakeProvider = ReturnType<typeof createFakeProvider>;
