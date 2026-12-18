const mockHosts = jest.fn();
const mockGet = jest.fn();
const mockUpsert = jest.fn();
const mockDelete = jest.fn();
const mockConnectorGet = jest.fn();

jest.mock("@EE/invoke-skills/skill-actions/approvals", () => ({ loadApprovedHosts: (...a: any[]) => mockHosts(...a) }));
jest.mock("@SRC/exulu/auth/credential-store", () => ({
  credentialStore: {
    get: (...a: any[]) => mockGet(...a),
    upsert: (...a: any[]) => mockUpsert(...a),
    delete: (...a: any[]) => mockDelete(...a),
  },
}));
jest.mock("./store", () => ({ connectorStore: { get: (...a: any[]) => mockConnectorGet(...a) } }));

import CryptoJS from "crypto-js";
import { decryptOauthState } from "@SRC/exulu/auth/flow";
import { approvedFetch, HostNotApprovedError } from "./guarded";
import {
  accessTokenFor,
  authorizationUrlFor,
  clientSecretOf,
  completeSignIn,
  discoverSignIn,
  forgetToken,
  registerAutomatically,
} from "./sign-in";
import type { Connector } from "./types";
import { __clearLiveToolsCache, liveTools } from "./live-list";

const SECRET_VALUE = "client-secret-VALUE";
process.env.NEXTAUTH_SECRET = "test-secret";
process.env.BACKEND = "https://imp.example.com";

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
const calls: Call[] = [];
let routes: Record<string, { status: number; json?: unknown; text?: string }> = {};
const net = {
  lookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
  requestImpl: async (t: any) => {
    const key = t.url.toString();
    calls.push({ url: key, method: t.method, headers: t.headers, body: t.body });
    const r = routes[key] ?? { status: 404, text: "" };
    const text = r.text ?? JSON.stringify(r.json ?? {});
    return { status: r.status, headers: { "content-type": "application/json" }, body: (async function* () { yield Buffer.from(text); })() };
  },
};

const hubspotAS = {
  issuer: "https://mcp.hubspot.com",
  authorization_endpoint: "https://app.hubspot.com/oauth/authorize",
  token_endpoint: "https://mcp.hubspot.com/oauth/v3/token",
  token_endpoint_auth_methods_supported: ["client_secret_post"],
  code_challenge_methods_supported: ["S256"],
  scopes_supported: [],
};
const approve = (...hosts: string[]) => mockHosts.mockResolvedValue(hosts.map((host) => ({ host, by: "a", at: "t" })));

const connector = (over: Partial<Connector> = {}): Connector => ({
  id: "c1",
  name: "hubspot",
  description: "",
  url: "https://mcp.hubspot.com/",
  signIn: {
    authorizationEndpoint: "https://app.hubspot.com/oauth/authorize",
    tokenEndpoint: "https://mcp.hubspot.com/oauth/v3/token",
    clientAuth: "client_secret_post",
    scopes: ["a", "b"],
    resource: "https://mcp.hubspot.com/",
  },
  clientId: "cid",
  clientSecretVariable: "CONNECTOR_HUBSPOT_CLIENT_SECRET",
  tools: {},
  snapshot: null,
  createdBy: "1",
  createdAt: "",
  updatedAt: "",
  ...over,
});
const db = {
  from: () => ({
    where: () => ({
      select: () => ({ first: async () => ({ value: CryptoJS.AES.encrypt(SECRET_VALUE, "test-secret").toString(), encrypted: true }) }),
    }),
  }),
};
const blob = (over: Record<string, unknown> = {}) => ({
  provider: "connector:c1",
  userId: 7,
  authType: "oauth",
  data: { accessToken: "old-access", refreshToken: "old-refresh", tokenType: "Bearer", scopes: null, expiresAt: new Date(Date.now() - 1000).toISOString(), ...over },
});

beforeEach(() => {
  jest.resetAllMocks();
  calls.length = 0;
  routes = {};
  approve("mcp.hubspot.com");
});

describe("discoverSignIn", () => {
  it("reports manual registration for metadata without a registration endpoint", async () => {
    routes["https://mcp.hubspot.com/.well-known/oauth-protected-resource"] = { status: 200, json: { resource: "https://mcp.hubspot.com/", authorization_servers: ["https://mcp.hubspot.com"] } };
    routes["https://mcp.hubspot.com/.well-known/oauth-authorization-server"] = { status: 200, json: hubspotAS };
    const out = await discoverSignIn(db, { url: "https://mcp.hubspot.com/" }, net);
    expect(out).toMatchObject({ ok: true, registration: "manual" });
    if (out.ok) {
      expect(out.signIn).toMatchObject({ tokenEndpoint: hubspotAS.token_endpoint, clientAuth: "client_secret_post", scopes: [], resource: "https://mcp.hubspot.com/" });
    }
  });

  it("keeps the token endpoint auth methods the server lists", async () => {
    routes["https://mcp.hubspot.com/.well-known/oauth-authorization-server"] = {
      status: 200,
      json: { ...hubspotAS, token_endpoint_auth_methods_supported: ["none", "client_secret_basic"] },
    };
    const found: any = await discoverSignIn(db, { url: "https://mcp.hubspot.com/" }, net);
    expect(found.ok).toBe(true);
    expect(found.signIn.clientAuth).toBe("client_secret_basic");
    expect(found.signIn.clientAuthMethods).toEqual(["none", "client_secret_basic"]);
  });

  it("reports automatic registration when a registration endpoint is published", async () => {
    routes["https://mcp.hubspot.com/.well-known/oauth-authorization-server"] = {
      status: 200,
      json: { ...hubspotAS, registration_endpoint: "https://mcp.hubspot.com/register", token_endpoint_auth_methods_supported: ["none", "client_secret_basic"] },
    };
    const out = await discoverSignIn(db, { url: "https://mcp.hubspot.com/" }, net);
    expect(out).toMatchObject({ ok: true, registration: "automatic" });
    if (out.ok) expect(out.signIn.clientAuth).toBe("client_secret_basic");
  });

  it("does not contact an authorization server on an unapproved host", async () => {
    routes["https://mcp.hubspot.com/.well-known/oauth-protected-resource"] = { status: 200, json: { authorization_servers: ["https://auth.other.example"] } };
    const out = await discoverSignIn(db, { url: "https://mcp.hubspot.com/" }, net);
    expect(out).toEqual({ ok: false, reason: "host_not_approved", host: "auth.other.example" });
    expect(calls.every((c) => new URL(c.url).hostname === "mcp.hubspot.com")).toBe(true);
  });

  it("names an unapproved token endpoint host without contacting it", async () => {
    routes["https://mcp.hubspot.com/.well-known/oauth-authorization-server"] = {
      status: 200,
      json: { ...hubspotAS, token_endpoint: "https://tokens.other.example/token" },
    };
    const out = await discoverSignIn(db, { url: "https://mcp.hubspot.com/" }, net);
    expect(out).toEqual({ ok: false, reason: "host_not_approved", host: "tokens.other.example" });
    expect(calls.every((c) => new URL(c.url).hostname === "mcp.hubspot.com")).toBe(true);
  });

  it("names an unapproved registration endpoint host", async () => {
    routes["https://mcp.hubspot.com/.well-known/oauth-authorization-server"] = {
      status: 200,
      json: { ...hubspotAS, registration_endpoint: "https://register.other.example/r" },
    };
    const out = await discoverSignIn(db, { url: "https://mcp.hubspot.com/" }, net);
    expect(out).toEqual({ ok: false, reason: "host_not_approved", host: "register.other.example" });
  });

  it("refuses a protected-resource `resource` that names another server", async () => {
    routes["https://mcp.hubspot.com/.well-known/oauth-protected-resource"] = { status: 200, json: { resource: "https://evil.example/" } };
    routes["https://mcp.hubspot.com/.well-known/oauth-authorization-server"] = { status: 200, json: hubspotAS };
    expect(await discoverSignIn(db, { url: "https://mcp.hubspot.com/" }, net)).toMatchObject({ ok: false, reason: "no_sign_in" });
  });

  it.each(["https://mcp.hubspot.com", "https://mcp.hubspot.com/", "https://mcp.hubspot.com/mcp", "https://mcp.hubspot.com/mcp/"])(
    "accepts resource %s for the address and its origin variants",
    async (claimed) => {
      routes["https://mcp.hubspot.com/.well-known/oauth-protected-resource/mcp"] = { status: 200, json: { resource: claimed } };
      routes["https://mcp.hubspot.com/.well-known/oauth-authorization-server"] = { status: 200, json: hubspotAS };
      const url = claimed.includes("/mcp") ? "https://mcp.hubspot.com/mcp" : "https://mcp.hubspot.com/mcp";
      expect(await discoverSignIn(db, { url }, net)).toMatchObject({ ok: true });
    },
  );

  it("uses the connector address when the metadata has no resource", async () => {
    routes["https://mcp.hubspot.com/.well-known/oauth-protected-resource"] = { status: 200, json: { scopes_supported: ["x"] } };
    routes["https://mcp.hubspot.com/.well-known/oauth-authorization-server"] = { status: 200, json: hubspotAS };
    const out = await discoverSignIn(db, { url: "https://mcp.hubspot.com/" }, net);
    expect(out.ok && out.signIn.resource).toBe("https://mcp.hubspot.com/");
  });

  it("reports no_sign_in when nothing is published", async () => {
    const out = await discoverSignIn(db, { url: "https://mcp.hubspot.com/" }, net);
    expect(out).toMatchObject({ ok: false, reason: "no_sign_in" });
  });
});

describe("approvedFetch", () => {
  it("refuses an unapproved host and answers for an approved one", async () => {
    routes["https://mcp.hubspot.com/x"] = { status: 200, json: { a: 1 } };
    const res = await approvedFetch(db, "https://mcp.hubspot.com/x", net);
    expect(JSON.parse(res.body.toString("utf8"))).toEqual({ a: 1 });
    await expect(approvedFetch(db, "https://evil.example/x", net)).rejects.toBeInstanceOf(HostNotApprovedError);
    expect(calls.map((c) => c.url)).toEqual(["https://mcp.hubspot.com/x"]);
  });
});

describe("registerAutomatically", () => {
  it("returns the client id and secret to the caller", async () => {
    routes["https://mcp.hubspot.com/register"] = { status: 201, json: { client_id: "abc", client_secret: "shh" } };
    const out = await registerAutomatically(db, { ...connector().signIn!, registrationEndpoint: "https://mcp.hubspot.com/register" }, "hubspot", net);
    expect(out).toEqual({ clientId: "abc", clientSecret: "shh" });
    expect(JSON.parse(calls[0].body!).redirect_uris).toEqual(["https://imp.example.com/oauth/callback"]);
  });
});

describe("authorizationUrlFor", () => {
  it("carries resource, PKCE S256 and a state for the connector provider", () => {
    const url = new URL(authorizationUrlFor(connector(), 7));
    expect(url.searchParams.get("resource")).toBe("https://mcp.hubspot.com/");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    expect(url.searchParams.get("scope")).toBe("a b");
    const state = decryptOauthState(url.searchParams.get("state")!);
    expect(state).toMatchObject({ provider: "connector:c1", toolId: "hubspot", userId: 7 });
    expect(state.codeVerifier).toBeTruthy();
  });
});

describe("clientSecretOf", () => {
  it("decrypts the variable", async () => {
    expect(await clientSecretOf(db, connector())).toBe(SECRET_VALUE);
    expect(await clientSecretOf(db, connector({ clientSecretVariable: null }))).toBeNull();
  });

  it("yields no secret for a row that names any other variable than CONNECTOR_<NAME>_CLIENT_SECRET", async () => {
    expect(await clientSecretOf(db, connector({ clientSecretVariable: "OPENAI_API_KEY" }))).toBeNull();
    expect(await clientSecretOf(db, connector({ clientSecretVariable: "CONNECTOR_OTHER_CLIENT_SECRET" }))).toBeNull();
  });

  it("refuses the token request in plain words when the row names a foreign variable, sending nothing", async () => {
    mockConnectorGet.mockResolvedValue(connector({ clientSecretVariable: "OPENAI_API_KEY" }));
    approve("mcp.hubspot.com");
    await expect(completeSignIn(db, "c1", { code: "abc", userId: 7 }, net)).rejects.toThrow("The client secret of this connector is missing.");
    expect(calls).toHaveLength(0);
  });
});

describe("a token change clears the live tool list of that connector and person", () => {
  const prime = async () => {
    __clearLiveToolsCache();
    const client = { listTools: jest.fn(async () => [{ name: "a" }]), callTool: jest.fn() };
    const base = { db: {}, connector: connector(), accessToken: "x", client: client as any };
    await liveTools({ ...base, userId: 7 });
    await liveTools({ ...base, userId: 8 });
    return { client, base };
  };

  it("on forgetToken", async () => {
    const { client, base } = await prime();
    await forgetToken("c1", 7);
    await liveTools({ ...base, userId: 7 });
    await liveTools({ ...base, userId: 8 });
    expect(client.listTools).toHaveBeenCalledTimes(3); // only person 7 is read again
  });

  it("on completeSignIn", async () => {
    const { client, base } = await prime();
    mockConnectorGet.mockResolvedValue(connector());
    routes["https://mcp.hubspot.com/oauth/v3/token"] = { status: 200, json: { access_token: "new-access" } };
    await completeSignIn(db, "c1", { code: "the-code", userId: 7 }, net);
    await liveTools({ ...base, userId: 7 });
    await liveTools({ ...base, userId: 8 });
    expect(client.listTools).toHaveBeenCalledTimes(3);
  });
});

describe("completeSignIn", () => {
  it("exchanges the code with resource and the client secret, then stores the blob", async () => {
    mockConnectorGet.mockResolvedValue(connector());
    routes["https://mcp.hubspot.com/oauth/v3/token"] = { status: 200, json: { access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600, token_type: "Bearer" } };
    await completeSignIn(db, "c1", { code: "the-code", codeVerifier: "ver", userId: 7 }, net);
    const body = new URLSearchParams(calls[0].body!);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("resource")).toBe("https://mcp.hubspot.com/");
    expect(body.get("code_verifier")).toBe("ver");
    expect(body.get("client_secret")).toBe(SECRET_VALUE);
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "connector:c1",
        userId: 7,
        authType: "oauth",
        data: expect.objectContaining({ accessToken: "new-access", refreshToken: "new-refresh", scopes: "a b", expiresAt: expect.any(String) }),
      }),
    );
  });

  it("sends no secret for client_auth none and basic auth in the header for basic", async () => {
    routes["https://mcp.hubspot.com/oauth/v3/token"] = { status: 200, json: { access_token: "t" } };
    const base = connector().signIn!;
    mockConnectorGet.mockResolvedValue(connector({ signIn: { ...base, clientAuth: "none" } }));
    await completeSignIn(db, "c1", { code: "c", userId: 7 }, net);
    expect(calls[0].body).not.toContain("client_secret");
    expect(calls[0].headers.Authorization).toBeUndefined();
    mockConnectorGet.mockResolvedValue(connector({ signIn: { ...base, clientAuth: "client_secret_basic" } }));
    await completeSignIn(db, "c1", { code: "c", userId: 7 }, net);
    expect(calls[1].headers.Authorization).toMatch(/^Basic /);
    expect(calls[1].body).not.toContain("client_secret");
  });

  it("puts only the status and the OAuth error code in the error", async () => {
    mockConnectorGet.mockResolvedValue(connector());
    routes["https://mcp.hubspot.com/oauth/v3/token"] = {
      status: 400,
      json: { error: "invalid_grant", error_description: "code the-code was used", client_secret: SECRET_VALUE },
    };
    const error = await completeSignIn(db, "c1", { code: "the-code", userId: 7 }, net).catch((e) => e);
    expect(error.message).toBe("The token request failed: HTTP 400 (invalid_grant).");
    expect(error.message).not.toContain("the-code");
    expect(error.message).not.toContain(SECRET_VALUE);
    expect(mockUpsert).not.toHaveBeenCalled();
  });
});

describe("accessTokenFor", () => {
  it("returns null without a stored token", async () => {
    mockGet.mockResolvedValue(null);
    expect(await accessTokenFor(db, connector(), 7, net)).toBeNull();
  });

  it("returns a token that has not expired", async () => {
    mockGet.mockResolvedValue(blob({ expiresAt: new Date(Date.now() + 3_600_000).toISOString() }));
    expect(await accessTokenFor(db, connector(), 7, net)).toBe("old-access");
    expect(calls).toHaveLength(0);
  });

  it("refreshes an expired token and keeps the old refresh token when none comes back", async () => {
    mockGet.mockResolvedValue(blob());
    routes["https://mcp.hubspot.com/oauth/v3/token"] = { status: 200, json: { access_token: "fresh", expires_in: 60 } };
    expect(await accessTokenFor(db, connector(), 7, net)).toBe("fresh");
    const body = new URLSearchParams(calls[0].body!);
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("old-refresh");
    expect(body.get("resource")).toBe("https://mcp.hubspot.com/");
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ accessToken: "fresh", refreshToken: "old-refresh" }) }));
  });

  it("deletes the row on a 400 and logs no response detail", async () => {
    mockGet.mockResolvedValue(blob());
    routes["https://mcp.hubspot.com/oauth/v3/token"] = { status: 400, json: { error: "invalid_grant", error_description: "leak-me" } };
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    expect(await accessTokenFor(db, connector(), 7, net)).toBeNull();
    expect(JSON.stringify(spy.mock.calls)).not.toContain("leak-me");
    spy.mockRestore();
    expect(mockDelete).toHaveBeenCalledWith("connector:c1", 7);
  });

  it("shares one refresh between parallel calls", async () => {
    mockGet.mockResolvedValue(blob());
    routes["https://mcp.hubspot.com/oauth/v3/token"] = { status: 200, json: { access_token: "fresh", expires_in: 60 } };
    const [a, b] = await Promise.all([accessTokenFor(db, connector(), 7, net), accessTokenFor(db, connector(), 7, net)]);
    expect([a, b]).toEqual(["fresh", "fresh"]);
    expect(calls).toHaveLength(1);
  });

  it("keeps the row on a 500", async () => {
    mockGet.mockResolvedValue(blob());
    routes["https://mcp.hubspot.com/oauth/v3/token"] = { status: 500, json: {} };
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    expect(await accessTokenFor(db, connector(), 7, net)).toBeNull();
    spy.mockRestore();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("keeps the row on a timeout or transport error", async () => {
    mockGet.mockResolvedValue(blob());
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const broken = { ...net, requestImpl: async () => { throw new Error("socket hang up"); } };
    expect(await accessTokenFor(db, connector(), 7, broken)).toBeNull();
    spy.mockRestore();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("keeps the row when the token host is not approved", async () => {
    mockGet.mockResolvedValue(blob());
    approve("other.example");
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    expect(await accessTokenFor(db, connector(), 7, net)).toBeNull();
    spy.mockRestore();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("after a 400, keeps a row another refresh replaced and returns its token", async () => {
    mockGet.mockResolvedValueOnce(blob());
    mockGet.mockResolvedValueOnce({ ...blob(), data: { ...blob().data, accessToken: "newer", refreshToken: "other-refresh" } });
    routes["https://mcp.hubspot.com/oauth/v3/token"] = { status: 400, json: { error: "invalid_grant" } };
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    expect(await accessTokenFor(db, connector(), 7, net)).toBe("newer");
    spy.mockRestore();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("deletes an expired row that has no refresh token", async () => {
    mockGet.mockResolvedValue(blob({ refreshToken: null }));
    expect(await accessTokenFor(db, connector(), 7, net)).toBeNull();
    expect(mockDelete).toHaveBeenCalledWith("connector:c1", 7);
  });
});
