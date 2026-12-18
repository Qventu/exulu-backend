import CryptoJS from "crypto-js";
import { createHash, randomBytes } from "node:crypto";
import { credentialStore } from "@SRC/exulu/auth/credential-store";
import {
  EXPIRY_SKEW_MS,
  STATE_TTL_MS,
  encryptOauthState,
  getOauthRedirectUri,
  oauthBlobToRecord,
  oauthRecordToBlob,
  type OauthBlob,
  type OauthTokenRecord,
} from "@SRC/exulu/auth/flow";
import type { guardedFetch } from "@SRC/exulu/net/guarded-fetch";
import { loadApprovedHosts } from "@EE/invoke-skills/skill-actions/approvals";
import { approvedFetch, HostNotApprovedError } from "./guarded";
import { forgetLiveTools } from "./live-list";
import { connectorStore } from "./store";
import { clientSecretVariableFor, providerKeyOf, type ClientAuth, type Connector, type ConnectorSignIn } from "./types";

/** Test seam: the request and address lookup of guardedFetch. */
export type Net = Pick<NonNullable<Parameters<typeof guardedFetch>[1]>, "requestImpl" | "lookup">;

export type Discovery =
  | { ok: true; signIn: ConnectorSignIn; registration: "automatic" | "manual" }
  | { ok: false; reason: "host_not_approved"; host: string }
  | { ok: false; reason: "no_sign_in" | "unreachable"; message: string };

/** Thrown for a failed sign-in request; the text carries the HTTP status and the OAuth `error` code only. */
export class SignInRequestError extends Error {
  /** The HTTP status the endpoint answered, when it answered. */
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "SignInRequestError";
    this.status = status;
  }
}

const OAUTH_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** "HTTP 400 (invalid_grant)": never any other part of the answer. */
const failure = (what: string, res: { status: number; body: Buffer }): SignInRequestError => {
  let code = "";
  try {
    const parsed = JSON.parse(res.body.toString("utf8"));
    if (typeof parsed?.error === "string" && OAUTH_ERROR_CODE.test(parsed.error)) code = ` (${parsed.error})`;
  } catch {
    // no readable error code
  }
  return new SignInRequestError(`${what} failed: HTTP ${res.status}${code}.`, res.status);
};

const readJson = (body: Buffer): any => {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
};

const isHttps = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

const wellKnown = (base: URL, suffix: string): string => {
  const path = base.pathname === "/" ? "" : base.pathname.replace(/\/+$/, "");
  return `${base.origin}/.well-known/${suffix}${path}`;
};

const getJson = async (db: any, url: string, net: Net): Promise<any | undefined> => {
  const res = await approvedFetch(db, url, { ...net, headers: { Accept: "application/json" }, maxBytes: 262_144 });
  if (res.status !== 200) return undefined;
  return readJson(res.body);
};

/** Reads the protected-resource metadata, then the authorization-server metadata. Never contacts an unapproved host. */
export const discoverSignIn = async (db: any, connector: Pick<Connector, "url">, net: Net = {}): Promise<Discovery> => {
  const server = new URL(connector.url);
  let unreachable = false;
  const attempt = async (url: string): Promise<any | undefined> => {
    try {
      return await getJson(db, url, net);
    } catch (error) {
      if (error instanceof HostNotApprovedError) throw error;
      unreachable = true;
      return undefined;
    }
  };
  try {
    let resource: any;
    for (const url of [wellKnown(server, "oauth-protected-resource"), `${server.origin}/.well-known/oauth-protected-resource`]) {
      resource = await attempt(url);
      if (resource) break;
    }
    const issuerText: unknown = Array.isArray(resource?.authorization_servers) ? resource.authorization_servers[0] : undefined;
    const issuer = isHttps(issuerText) ? new URL(issuerText) : new URL(server.origin);

    const trim = (v: string) => v.replace(/\/+$/, "");
    if (resource && resource.resource !== undefined) {
      const claimed = typeof resource.resource === "string" ? trim(resource.resource) : "";
      if (!claimed || (claimed !== trim(connector.url) && claimed !== server.origin)) {
        return { ok: false, reason: "no_sign_in", message: "The sign-in details name a different server than this address." };
      }
    }

    let meta: any;
    const candidates = [
      wellKnown(issuer, "oauth-authorization-server"),
      wellKnown(issuer, "openid-configuration"),
      `${issuer.toString().replace(/\/+$/, "")}/.well-known/openid-configuration`,
    ];
    for (const url of candidates) {
      meta = await attempt(url);
      if (meta) break;
    }
    if (!meta) {
      return unreachable
        ? { ok: false, reason: "unreachable", message: "The sign-in details of this server could not be loaded." }
        : { ok: false, reason: "no_sign_in", message: "This server does not publish sign-in details." };
    }
    if (!isHttps(meta.authorization_endpoint) || !isHttps(meta.token_endpoint)) {
      return { ok: false, reason: "no_sign_in", message: "The server's sign-in details are incomplete." };
    }
    const challenge: unknown = meta.code_challenge_methods_supported;
    if (Array.isArray(challenge) && !challenge.includes("S256")) {
      return { ok: false, reason: "no_sign_in", message: "The server does not support the required sign-in protection (S256)." };
    }
    const listed: unknown[] = Array.isArray(meta.token_endpoint_auth_methods_supported) ? meta.token_endpoint_auth_methods_supported : [];
    const order: ClientAuth[] = ["client_secret_post", "client_secret_basic", "none"];
    const clientAuth = order.find((m) => listed.includes(m)) ?? "client_secret_post";
    const clientAuthMethods = listed.filter((m): m is ClientAuth => order.includes(m as ClientAuth));
    const scopes = Array.isArray(resource?.scopes_supported)
      ? resource.scopes_supported.filter((s: unknown): s is string => typeof s === "string")
      : [];
    const registrationEndpoint = isHttps(meta.registration_endpoint) ? meta.registration_endpoint : undefined;
    // Hosts this platform will call later must be approved now, so the super admin is asked.
    const approved = new Set((await loadApprovedHosts(db)).map((h) => h.host.toLowerCase()));
    for (const endpoint of [meta.token_endpoint, registrationEndpoint]) {
      if (!endpoint) continue;
      const host = new URL(endpoint).hostname.toLowerCase();
      if (!approved.has(host)) return { ok: false, reason: "host_not_approved", host };
    }
    const signIn: ConnectorSignIn = {
      authorizationEndpoint: meta.authorization_endpoint,
      tokenEndpoint: meta.token_endpoint,
      ...(registrationEndpoint ? { registrationEndpoint } : {}),
      clientAuth,
      ...(clientAuthMethods.length ? { clientAuthMethods } : {}),
      scopes,
      resource: typeof resource?.resource === "string" && resource.resource ? resource.resource : connector.url,
    };
    return { ok: true, signIn, registration: registrationEndpoint ? "automatic" : "manual" };
  } catch (error) {
    if (error instanceof HostNotApprovedError) return { ok: false, reason: "host_not_approved", host: error.host };
    return { ok: false, reason: "unreachable", message: "The sign-in details of this server could not be loaded." };
  }
};

/** Registers the platform as a client (redirect = getOauthRedirectUri()). The secret, if any, is returned to the caller only. */
export const registerAutomatically = async (
  db: any,
  signIn: ConnectorSignIn,
  name: string,
  net: Net = {},
): Promise<{ clientId: string; clientSecret?: string }> => {
  if (!signIn.registrationEndpoint) throw new SignInRequestError("This server does not offer automatic registration.");
  const res = await approvedFetch(db, signIn.registrationEndpoint, {
    ...net,
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [getOauthRedirectUri()],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: signIn.clientAuth,
      ...(signIn.scopes.length ? { scope: signIn.scopes.join(" ") } : {}),
    }),
    maxBytes: 262_144,
  });
  if (res.status < 200 || res.status >= 300) throw failure("Registration", res);
  const data = readJson(res.body);
  if (typeof data?.client_id !== "string" || !data.client_id) {
    throw new SignInRequestError("Registration failed: the answer has no client id.");
  }
  return {
    clientId: data.client_id,
    ...(typeof data.client_secret === "string" && data.client_secret ? { clientSecret: data.client_secret } : {}),
  };
};

export const authorizationUrlFor = (connector: Connector, userId: number): string => {
  if (!connector.signIn || !connector.clientId) throw new Error("This connector is not set up for sign-in yet.");
  const codeVerifier = randomBytes(48).toString("base64url");
  const state = encryptOauthState({
    provider: providerKeyOf(connector.id),
    toolId: connector.name,
    userId,
    codeVerifier,
    exp: Date.now() + STATE_TTL_MS,
  });
  const url = new URL(connector.signIn.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", connector.clientId);
  url.searchParams.set("redirect_uri", getOauthRedirectUri());
  if (connector.signIn.scopes.length) url.searchParams.set("scope", connector.signIn.scopes.join(" "));
  url.searchParams.set("resource", connector.signIn.resource);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", createHash("sha256").update(codeVerifier).digest("base64url"));
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
};

/** The decrypted client secret from the connector's variable; never logged or returned to a tool. */
export const clientSecretOf = async (db: any, connector: Connector): Promise<string | null> => {
  // Only the connector's own variable: a row naming any other one (another stored key) yields nothing.
  if (!connector.clientSecretVariable || connector.clientSecretVariable !== clientSecretVariableFor(connector.name)) return null;
  const row = await db.from("variables").where({ name: connector.clientSecretVariable }).select("value", "encrypted").first();
  if (!row || typeof row.value !== "string") return null;
  if (!row.encrypted) return row.value === "" ? null : row.value;
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) return null;
  try {
    const value = CryptoJS.AES.decrypt(row.value, secret).toString(CryptoJS.enc.Utf8);
    return value === "" ? null : value;
  } catch {
    return null;
  }
};

type TokenAnswer = { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; token_type?: unknown; scope?: unknown };

const postToken = async (
  db: any,
  connector: Connector,
  params: Record<string, string>,
  net: Net,
): Promise<OauthTokenRecord> => {
  const signIn = connector.signIn;
  if (!signIn || !connector.clientId) throw new SignInRequestError("This connector is not set up for sign-in yet.");
  const body = new URLSearchParams({ ...params, resource: signIn.resource });
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  if (signIn.clientAuth === "none") {
    body.set("client_id", connector.clientId);
  } else {
    const secret = await clientSecretOf(db, connector);
    if (!secret) throw new SignInRequestError("The client secret of this connector is missing.");
    if (signIn.clientAuth === "client_secret_basic") {
      const pair = `${encodeURIComponent(connector.clientId)}:${encodeURIComponent(secret)}`;
      headers.Authorization = `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
    } else {
      body.set("client_id", connector.clientId);
      body.set("client_secret", secret);
    }
  }
  const res = await approvedFetch(db, signIn.tokenEndpoint, { ...net, method: "POST", headers, body: body.toString(), maxBytes: 262_144 });
  if (res.status < 200 || res.status >= 300) throw failure("The token request", res);
  const data = readJson(res.body) as TokenAnswer | undefined;
  if (!data || typeof data.access_token !== "string" || !data.access_token) {
    throw new SignInRequestError("The token request failed: the answer has no access token.");
  }
  const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : null;
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : null,
    tokenType: typeof data.token_type === "string" ? data.token_type : null,
    scopes: typeof data.scope === "string" ? data.scope : signIn.scopes.length ? signIn.scopes.join(" ") : null,
    expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : null,
  };
};

/** Called by the callback: exchanges the code and stores the token for (connector, user). */
export const completeSignIn = async (
  db: any,
  connectorId: string,
  input: { code: string; codeVerifier?: string; userId: number },
  net: Net = {},
): Promise<void> => {
  const connector = await connectorStore.get(db, connectorId);
  if (!connector) throw new SignInRequestError("This connector does not exist.");
  const record = await postToken(
    db,
    connector,
    {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: getOauthRedirectUri(),
      ...(input.codeVerifier ? { code_verifier: input.codeVerifier } : {}),
    },
    net,
  );
  await credentialStore.upsert({
    provider: providerKeyOf(connector.id),
    userId: input.userId,
    authType: "oauth",
    data: { ...oauthRecordToBlob(record) },
  });
  forgetLiveTools(connector.id, input.userId);
};

export const forgetToken = async (connectorId: string, userId: number): Promise<void> => {
  await credentialStore.delete(providerKeyOf(connectorId), userId);
  forgetLiveTools(connectorId, userId);
};

const refreshing = new Map<string, Promise<string | null>>();

const refreshOnce = async (db: any, connector: Connector, userId: number, sent: string, net: Net): Promise<string | null> => {
  const provider = providerKeyOf(connector.id);
  try {
    const refreshed = await postToken(db, connector, { grant_type: "refresh_token", refresh_token: sent }, net);
    if (!refreshed.refreshToken) refreshed.refreshToken = sent;
    await credentialStore.upsert({ provider, userId, authType: "oauth", data: { ...oauthRecordToBlob(refreshed) } });
    return refreshed.accessToken;
  } catch (error) {
    // The kind of the failure only: the text never holds a token or a response body.
    console.error(`[EXULU] Connector token refresh failed for "${connector.name}": ${error instanceof Error ? error.name : "error"}`);
    const rejected = error instanceof SignInRequestError && (error.status === 400 || error.status === 401);
    if (!rejected) return null; // transport error, timeout, 5xx, unapproved host: the row stays
    const current = await credentialStore.get(provider, userId);
    if (!current) return null;
    const now = oauthBlobToRecord(current.data as unknown as OauthBlob);
    if (now.refreshToken !== sent) return now.accessToken; // another refresh replaced it meanwhile
    await forgetToken(connector.id, userId);
    return null;
  }
};

/** A usable access token, refreshed when needed (one refresh at a time per connector and person); null = the person must connect. */
export const accessTokenFor = async (db: any, connector: Connector, userId: number, net: Net = {}): Promise<string | null> => {
  const row = await credentialStore.get(providerKeyOf(connector.id), userId);
  if (!row) return null;
  const stored = oauthBlobToRecord(row.data as unknown as OauthBlob);
  const expired = stored.expiresAt ? stored.expiresAt.getTime() <= Date.now() + EXPIRY_SKEW_MS : false;
  if (!expired) return stored.accessToken;
  if (!stored.refreshToken) {
    await forgetToken(connector.id, userId);
    return null;
  }
  const key = `${connector.id}:${userId}`;
  const running = refreshing.get(key);
  if (running) return running;
  const work = refreshOnce(db, connector, userId, stored.refreshToken, net).finally(() => refreshing.delete(key));
  refreshing.set(key, work);
  return work;
};
