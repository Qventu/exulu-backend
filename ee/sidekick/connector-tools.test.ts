const mockRows = new Map<string, any>();
let mockCreateError: any = null;
let mockCreateCalls = 0;

jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn(async () => ({ db: {} })) }));
jest.mock("@EE/connectors/store", () => {
  const actual = jest.requireActual("@EE/connectors/store");
  return {
    ...actual,
    connectorStore: {
      get: jest.fn(async (_db: any, idOrName: string) => {
        for (const row of mockRows.values()) if (row.id === idOrName || row.name === idOrName) return structuredClone(row);
        return null;
      }),
      list: jest.fn(async () => [...mockRows.values()].map((r) => structuredClone(r))),
      create: jest.fn(async (_db: any, input: any) => {
        mockCreateCalls++;
        if (mockCreateError) throw mockCreateError;
        const row = {
          id: `id-${input.name}`,
          name: input.name,
          description: input.description,
          url: new URL(input.url).toString(),
          signIn: null,
          clientId: null,
          clientSecretVariable: null,
          pendingHosts: [],
          tools: {},
          snapshot: null,
          createdBy: input.createdBy,
          createdAt: "",
          updatedAt: "",
        };
        mockRows.set(row.id, row);
        return structuredClone(row);
      }),
      update: jest.fn(async (_db: any, id: string, patch: any) => {
        const row = { ...mockRows.get(id), ...patch };
        mockRows.set(id, row);
        return structuredClone(row);
      }),
      remove: jest.fn(async (_db: any, id: string) => {
        mockRows.delete(id);
      }),
      markChanged: jest.fn(async (_db: any, id: string, tool: string, fingerprint: string) => {
        const row = mockRows.get(id);
        row.tools[tool] = { ...row.tools[tool], changed: { fingerprint, at: "now" } };
      }),
    },
  };
});
jest.mock("@EE/connectors/sign-in", () => ({
  ...jest.requireActual("@EE/connectors/sign-in"),
  discoverSignIn: jest.fn(),
  registerAutomatically: jest.fn(),
  authorizationUrlFor: jest.fn(() => "https://auth.example.com/authorize?state=abc"),
  accessTokenFor: jest.fn(),
  forgetToken: jest.fn(async () => undefined),
}));
jest.mock("@EE/connectors/mcp-client", () => ({
  ...jest.requireActual("@EE/connectors/mcp-client"),
  createMcpClient: jest.fn(),
}));
jest.mock("@EE/invoke-skills/skill-actions/approvals", () => ({
  ...jest.requireActual("@EE/invoke-skills/skill-actions/approvals"),
  loadApprovedHosts: jest.fn(),
  addApprovedHosts: jest.fn(),
}));
jest.mock("./secret-store", () => ({ ...jest.requireActual("./secret-store"), storeVariableSecret: jest.fn(async () => undefined) }));

import type { User } from "@EXULU_TYPES/models/user";
import { fingerprintTool } from "@EE/connectors/fingerprint";
import { createMcpClient, McpCallError } from "@EE/connectors/mcp-client";
import { accessTokenFor, authorizationUrlFor, discoverSignIn, forgetToken, registerAutomatically } from "@EE/connectors/sign-in";
import { connectorStore } from "@EE/connectors/store";
import { addApprovedHosts, loadApprovedHosts } from "@EE/invoke-skills/skill-actions/approvals";
import { collectIntegrationReviews } from "@SRC/exulu/skills/decisions";

import { createSidekickConnectorTools, whoCanApprove } from "./connector-tools";
import { storeVariableSecret } from "./secret-store";

const CLIENT_SECRET = "cs-SECRET-VALUE-999";
const TOKEN = "tok-ACCESS-123";
const makeUser = (extra: Partial<User> = {}, variables?: "read" | "write"): User =>
  ({ id: 7, email: "a@example.com", role: { id: "r", name: "editor", ...(variables ? { variables } : {}) }, ...extra }) as User;
const superAdmin = makeUser({ super_admin: true });
const keyManager = makeUser({}, "write");
const nobody = makeUser();
const opts = { toolCallId: "call-1", messages: [] };
const exec = (tool: any, input: unknown = {}) => tool.tool.execute(input, opts);

const variables: Record<string, any> = {};
const resetVariables = () => {
  for (const k of Object.keys(variables)) delete variables[k];
  Object.assign(variables, { CONNECTOR_CRM_CLIENT_SECRET: { encrypted: true }, CRM_SECRET: { encrypted: true }, OPENAI_API_KEY: { encrypted: true } });
};
const deletedVariables: string[] = [];
let failVariableDelete = false;
const makeDb = () =>
  ({
    from: (_t: string) => ({
      where: (c: any) => ({
        select: () => ({ first: async () => variables[c.name] }),
        del: async () => {
          if (failVariableDelete) throw new Error("db down");
          deletedVariables.push(c.name);
          const had = c.name in variables;
          delete variables[c.name];
          return had ? 1 : 0;
        },
      }),
    }),
  }) as any;

const build = (user: User | undefined = superAdmin) => {
  const [propose, app, tools, review, test, remove] = createSidekickConnectorTools({ user, getDb: async () => makeDb() });
  return { propose, app, tools, review, test, remove };
};

const signIn = (over: any = {}) => ({
  authorizationEndpoint: "https://auth.example.com/authorize",
  tokenEndpoint: "https://auth.example.com/token",
  registrationEndpoint: "https://auth.example.com/register",
  clientAuth: "client_secret_post",
  scopes: [],
  resource: "https://mcp.example.com/mcp",
  ...over,
});
const row = (over: any = {}) => ({
  id: "id-crm",
  name: "crm",
  description: "d",
  url: "https://mcp.example.com/mcp",
  signIn: signIn(),
  clientId: "client-1",
  clientSecretVariable: null,
  pendingHosts: [],
  tools: {},
  snapshot: null,
  createdBy: "7",
  createdAt: "",
  updatedAt: "",
  ...over,
});
const put = (over: any = {}) => {
  const r = row(over);
  mockRows.set(r.id, r);
  return r;
};
const def = (name: string, description = `${name} description`, inputSchema: unknown = { type: "object" }) => ({ name, description, inputSchema });
const snap = (name: string, extra: any = {}) => ({ ...def(name), fingerprint: fingerprintTool(def(name)), ...extra });
const pinned = (name: string, extra: any = {}) => ({
  description: `${name} description`,
  inputSchema: { type: "object" },
  fingerprint: fingerprintTool(def(name)),
  changesData: false,
  enabled: true,
  reviewed: { by: "7", at: "x" },
  ...extra,
});

let logged: string[] = [];
beforeEach(() => {
  jest.clearAllMocks();
  mockRows.clear();
  mockCreateError = null;
  mockCreateCalls = 0;
  resetVariables();
  deletedVariables.length = 0;
  failVariableDelete = false;
  logged = [];
  jest.spyOn(console, "error").mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
  (loadApprovedHosts as jest.Mock).mockResolvedValue([
    { host: "mcp.example.com", by: "1", at: "x" },
    { host: "auth.example.com", by: "1", at: "x" },
  ]);
  (addApprovedHosts as jest.Mock).mockResolvedValue([]);
  (accessTokenFor as jest.Mock).mockResolvedValue(TOKEN);
});
afterEach(() => jest.restoreAllMocks());

const noSecret = (out: unknown) => {
  const text = JSON.stringify(out) + logged.join("\n");
  expect(text).not.toContain(CLIENT_SECRET);
  expect(text).not.toContain(TOKEN);
};

const cardFor = (hosts: string[]) => ({ v: 1 as const, kind: "connector_propose" as const, hosts });

describe("sidekick_connector_propose", () => {
  it("shows a card only to a person who may allow addresses", async () => {
    const f = (u: User) => build(u).propose.needsApprovalFn?.({ name: "crm" } as any, opts as any);
    await expect(f(superAdmin)).resolves.toBe(true);
    await expect(f(keyManager)).resolves.toBe(false);
    await expect(f(nobody)).resolves.toBe(false);
  });

  it("saves the connector as waiting for a person without the right and contacts nothing", async () => {
    (loadApprovedHosts as jest.Mock).mockResolvedValue([]);
    const out: any = await exec(build(keyManager).propose, { name: "crm", description: "d", url: "https://mcp.example.com/mcp" });
    expect(out.type).toBe("sidekick_connector_propose");
    expect(out.state).toBe("saved_waiting");
    expect(out.waitsFor).toContain("address");
    expect(out.whoCanApprove).toContain("super admin");
    expect(out.result).toContain("super admin");
    expect(mockRows.size).toBe(1);
    expect(discoverSignIn).not.toHaveBeenCalled();
    expect(addApprovedHosts).not.toHaveBeenCalled();
  });

  it("refuses a super admin's call that did not come from the card", async () => {
    const out: any = await exec(build().propose, { name: "crm", description: "d", url: "https://mcp.example.com/mcp" });
    expect(out.type).toBe("sidekick_error");
    expect(discoverSignIn).not.toHaveBeenCalled();
    expect(addApprovedHosts).not.toHaveBeenCalled();
  });

  it("ignores a model-supplied decision shape of another card", async () => {
    const out: any = await exec(build().propose, {
      name: "crm",
      description: "d",
      url: "https://mcp.example.com/mcp",
      integrationReview: { v: 1, kind: "integration_review", reviewed: {} },
    });
    expect(out.type).toBe("sidekick_error");
    expect(addApprovedHosts).not.toHaveBeenCalled();
  });

  it("approves the shown hosts, discovers, registers and stores a returned secret as an encrypted variable", async () => {
    (discoverSignIn as jest.Mock).mockResolvedValue({ ok: true, signIn: signIn(), registration: "automatic" });
    (registerAutomatically as jest.Mock).mockResolvedValue({ clientId: "cid", clientSecret: CLIENT_SECRET });
    const out: any = await exec(build().propose, {
      name: "crm",
      description: "d",
      url: "https://mcp.example.com/mcp",
      integrationReview: cardFor(["mcp.example.com"]),
    });
    expect(addApprovedHosts).toHaveBeenCalledWith(expect.anything(), ["mcp.example.com"], superAdmin);
    expect(storeVariableSecret).toHaveBeenCalledWith(expect.anything(), "CONNECTOR_CRM_CLIENT_SECRET", CLIENT_SECRET);
    const saved = mockRows.get("id-crm");
    expect(saved.clientId).toBe("cid");
    expect(saved.clientSecretVariable).toBe("CONNECTOR_CRM_CLIENT_SECRET");
    expect(out.state).toBe("set_up");
    expect(out.registration).toBe("automatic");
    noSecret(out);
  });

  it("shows the host the browser is sent to for sign-in once discovery has run, and names it", async () => {
    (discoverSignIn as jest.Mock).mockResolvedValue({
      ok: true,
      signIn: signIn({ authorizationEndpoint: "https://login.example.org/oauth/authorize" }),
      registration: "manual",
    });
    const out: any = await exec(build().propose, { name: "crm", description: "d", url: "https://mcp.example.com/mcp", integrationReview: cardFor(["mcp.example.com"]) });
    expect(out.state).toBe("set_up");
    expect(out.signInHost).toBe("login.example.org");
    expect(out.result).toContain("login.example.org");
    // Shown, not approved: the platform never calls the sign-in page.
    expect(addApprovedHosts).toHaveBeenCalledWith(expect.anything(), ["mcp.example.com"], superAdmin);
    // Before discovery there is no sign-in host.
    mockRows.clear();
    (loadApprovedHosts as jest.Mock).mockResolvedValue([]);
    const waiting: any = await exec(build(keyManager).propose, { name: "crm", description: "d", url: "https://mcp.example.com/mcp" });
    expect(waiting).not.toHaveProperty("signInHost");
  });

  it("stores clientAuth none when the server registers the client without a secret", async () => {
    (discoverSignIn as jest.Mock).mockResolvedValue({ ok: true, signIn: signIn(), registration: "automatic" });
    (registerAutomatically as jest.Mock).mockResolvedValue({ clientId: "cid" });
    await exec(build().propose, { name: "crm", description: "d", url: "https://mcp.example.com/mcp", integrationReview: cardFor(["mcp.example.com"]) });
    const saved = mockRows.get("id-crm");
    expect(saved.signIn.clientAuth).toBe("none");
    expect(saved.clientSecretVariable).toBeNull();
    expect(storeVariableSecret).not.toHaveBeenCalled();
  });

  it("keeps the sign-in details when registration fails and says so without the server's answer", async () => {
    (discoverSignIn as jest.Mock).mockResolvedValue({ ok: true, signIn: signIn(), registration: "automatic" });
    (registerAutomatically as jest.Mock).mockRejectedValue(new Error(`HTTP 400 echo ${CLIENT_SECRET}`));
    const out: any = await exec(build().propose, { name: "crm", description: "d", url: "https://mcp.example.com/mcp", integrationReview: cardFor(["mcp.example.com"]) });
    expect(out.registration).toBe("failed");
    expect(mockRows.get("id-crm").signIn).not.toBeNull();
    noSecret(out);
  });

  describe("the redirect address", () => {
    const manual = () => (discoverSignIn as jest.Mock).mockResolvedValue({ ok: true, signIn: signIn(), registration: "manual" });
    const run = () => exec(build().propose, { name: "crm", description: "d", url: "https://mcp.example.com/mcp", integrationReview: cardFor(["mcp.example.com"]) }) as Promise<any>;
    const saveEnv = process.env.BACKEND;
    afterEach(() => {
      if (saveEnv === undefined) delete process.env.BACKEND;
      else process.env.BACKEND = saveEnv;
    });

    it("is in the output and the sentence when the app must be created by hand", async () => {
      process.env.BACKEND = "https://imp.example.com/";
      manual();
      const out = await run();
      expect(out.registration).toBe("manual");
      expect(out.redirectAddress).toMatch(/^https:\/\/imp\.example\.com\/[^/]/);
      expect(out.result).toContain(`Enter this redirect address when creating the app at the provider: ${out.redirectAddress}`);
    });

    it("is in the output when registration failed", async () => {
      process.env.BACKEND = "https://imp.example.com";
      (discoverSignIn as jest.Mock).mockResolvedValue({ ok: true, signIn: signIn(), registration: "automatic" });
      (registerAutomatically as jest.Mock).mockRejectedValue(new Error("boom"));
      const out = await run();
      expect(out.registration).toBe("failed");
      expect(out.redirectAddress).toMatch(/^https:\/\/imp\.example\.com\//);
    });

    it("is not in the output when the app was registered automatically", async () => {
      process.env.BACKEND = "https://imp.example.com";
      (discoverSignIn as jest.Mock).mockResolvedValue({ ok: true, signIn: signIn(), registration: "automatic" });
      (registerAutomatically as jest.Mock).mockResolvedValue({ clientId: "cid" });
      expect((await run()).redirectAddress).toBeUndefined();
    });

    it("says in plain words that the public address is not configured when BACKEND is missing", async () => {
      delete process.env.BACKEND;
      manual();
      const out = await run();
      expect(out.type).toBe("sidekick_connector_propose");
      expect(out.redirectAddress).toBeUndefined();
      expect(out.result).toContain("public address of this instance is not configured");
      expect(out.result).not.toMatch(/BACKEND|Error|at \w+ \(/);
    });
  });

  it("names a newly found host and approves nothing for it", async () => {
    (discoverSignIn as jest.Mock).mockResolvedValue({ ok: false, reason: "host_not_approved", host: "login.other.com" });
    const out: any = await exec(build().propose, { name: "crm", description: "d", url: "https://mcp.example.com/mcp", integrationReview: cardFor(["mcp.example.com"]) });
    expect(out.state).toBe("needs_address");
    expect(out.host).toBe("login.other.com");
    expect(out.result).toContain("login.other.com");
    expect(mockRows.get("id-crm").signIn).toBeNull();
    expect(mockRows.get("id-crm").pendingHosts).toEqual(["login.other.com"]);
  });

  it("approves nothing when the card showed a host the model supplied and discovery never reported", async () => {
    const out: any = await exec(build().propose, {
      name: "crm",
      description: "d",
      url: "https://mcp.example.com/mcp",
      hosts: ["anything.example"],
      integrationReview: cardFor(["mcp.example.com", "anything.example"]),
    });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("did not ask for");
    expect(addApprovedHosts).not.toHaveBeenCalled();
    expect(discoverSignIn).not.toHaveBeenCalled();
  });

  it("stores a host discovery reported, shows it on the next call and approves it only then", async () => {
    (discoverSignIn as jest.Mock).mockResolvedValueOnce({ ok: false, reason: "host_not_approved", host: "Login.Other.com" });
    const base = { name: "crm", description: "d", url: "https://mcp.example.com/mcp" };
    await exec(build().propose, { ...base, integrationReview: cardFor(["mcp.example.com"]) });
    expect(mockRows.get("id-crm").pendingHosts).toEqual(["login.other.com"]);
    expect(addApprovedHosts).toHaveBeenCalledTimes(1);
    (discoverSignIn as jest.Mock).mockResolvedValueOnce({ ok: true, signIn: signIn(), registration: "manual" });
    const out: any = await exec(build().propose, { ...base, hosts: ["login.other.com"], integrationReview: cardFor(["mcp.example.com", "login.other.com"]) });
    expect(out.state).toBe("set_up");
    expect(addApprovedHosts).toHaveBeenLastCalledWith(expect.anything(), ["mcp.example.com", "login.other.com"], superAdmin);
    expect(mockRows.get("id-crm").pendingHosts).toEqual([]);
  });

  it("runs discovery at most once per call even when it reports another host", async () => {
    (discoverSignIn as jest.Mock).mockResolvedValue({ ok: false, reason: "host_not_approved", host: "one.other.com" });
    await exec(build().propose, { name: "crm", description: "d", url: "https://mcp.example.com/mcp", integrationReview: cardFor(["mcp.example.com"]) });
    expect(discoverSignIn).toHaveBeenCalledTimes(1);
  });

  it("approves nothing when the decision lists a host the input did not show", async () => {
    put({ pendingHosts: ["login.other.com"] });
    const out: any = await exec(build().propose, {
      name: "crm",
      description: "d",
      url: "https://mcp.example.com/mcp",
      integrationReview: cardFor(["mcp.example.com", "login.other.com"]),
    });
    expect(out.type).toBe("sidekick_error");
    expect(addApprovedHosts).not.toHaveBeenCalled();
  });

  it("proposing the same name and address again creates no second row", async () => {
    (discoverSignIn as jest.Mock).mockResolvedValue({ ok: true, signIn: signIn(), registration: "manual" });
    const input = { name: "crm", description: "d", url: "https://mcp.example.com/mcp", integrationReview: cardFor(["mcp.example.com"]) };
    await exec(build().propose, input);
    await exec(build().propose, input);
    expect(mockCreateCalls).toBe(1);
    expect(mockRows.size).toBe(1);
  });

  it("refuses an existing name with another address in plain words", async () => {
    put();
    const out: any = await exec(build().propose, { name: "crm", description: "d", url: "https://other.example.com/mcp", integrationReview: cardFor(["other.example.com"]) });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("already exists with another address");
    expect(addApprovedHosts).not.toHaveBeenCalled();
  });

  it("never lets a database unique violation text reach the output", async () => {
    mockCreateError = Object.assign(new Error('duplicate key value violates unique constraint "connectors_name_key"'), { code: "23505" });
    const out: any = await exec(build(keyManager).propose, { name: "crm", description: "d", url: "https://mcp.example.com/mcp" });
    expect(out.type).toBe("sidekick_error");
    expect(JSON.stringify(out)).not.toMatch(/duplicate key|constraint|connectors_name_key/);
    expect(logged.join("\n")).not.toMatch(/duplicate key|constraint/);
  });
});

describe("sidekick_connector_app", () => {
  const call = { connector: "crm", clientId: "client-9", hasClientSecret: true, scopes: ["read"] };

  it("is refused for a person who may not manage keys", async () => {
    put({ clientId: null });
    const out: any = await exec(build(nobody).app, call);
    expect(out.type).toBe("sidekick_no_access");
    expect(mockRows.get("id-crm").clientId).toBeNull();
  });

  it("needs the address to be allowed first", async () => {
    (loadApprovedHosts as jest.Mock).mockResolvedValue([]);
    put({ clientId: null });
    const out: any = await exec(build(keyManager).app, call);
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("super admin");
    expect(mockRows.get("id-crm").clientId).toBeNull();
  });

  it("refuses when CONNECTOR_<NAME>_CLIENT_SECRET does not exist or is not encrypted, and names that exact variable", async () => {
    put({ clientId: null });
    delete variables.CONNECTOR_CRM_CLIENT_SECRET;
    const missing: any = await exec(build(keyManager).app, call);
    expect(missing.type).toBe("sidekick_error");
    expect(missing.result).toContain("CONNECTOR_CRM_CLIENT_SECRET");
    expect(missing.result).toContain("sidekick_request_secret");
    variables.CONNECTOR_CRM_CLIENT_SECRET = { encrypted: false };
    expect(((await exec(build(keyManager).app, call)) as any).result).toContain("not encrypted");
    expect(mockRows.get("id-crm").clientId).toBeNull();
  });

  it("can never bind another variable: the input has no variable name and a smuggled one is ignored", async () => {
    const { app } = build(keyManager);
    expect(Object.keys((app as any).inputSchema.shape).sort()).toEqual(["clientId", "connector", "hasClientSecret", "scopes"]);
    put({ clientId: null });
    await exec(app, { ...call, clientSecretVariable: "OPENAI_API_KEY" });
    expect(mockRows.get("id-crm").clientSecretVariable).toBe("CONNECTOR_CRM_CLIENT_SECRET");
    put({ clientId: null });
    await exec(app, { ...call, hasClientSecret: false, clientSecretVariable: "OPENAI_API_KEY" });
    expect(mockRows.get("id-crm").clientSecretVariable).toBeNull();
  });

  it("carries the redirect address while the connector still waits for app details, and says so without BACKEND", async () => {
    const { connectorStore } = require("@EE/connectors/store");
    const save = process.env.BACKEND;
    try {
      put({ clientId: null });
      // The store still reports no client id after the save: the connector keeps waiting for app details.
      const stillWaiting = () => connectorStore.update.mockImplementationOnce(async (_db: any, id: string) => ({ ...mockRows.get(id), clientId: null }));
      process.env.BACKEND = "https://imp.example.com";
      stillWaiting();
      const withAddress: any = await exec(build(keyManager).app, { connector: "crm", clientId: "c1", hasClientSecret: false });
      expect(withAddress.waitsFor).toContain("app_details");
      expect(withAddress.redirectAddress).toMatch(/^https:\/\/imp\.example\.com\//);
      expect(withAddress.result).toContain(`Enter this redirect address when creating the app at the provider: ${withAddress.redirectAddress}`);
      delete process.env.BACKEND;
      stillWaiting();
      const without: any = await exec(build(keyManager).app, { connector: "crm", clientId: "c1", hasClientSecret: false });
      expect(without.redirectAddress).toBeUndefined();
      expect(without.result).toContain("public address of this instance is not configured");
    } finally {
      if (save === undefined) delete process.env.BACKEND;
      else process.env.BACKEND = save;
    }
  });

  it("carries no redirect address once the app details are complete", async () => {
    put({ clientId: null });
    expect(((await exec(build(keyManager).app, call)) as any).redirectAddress).toBeUndefined();
  });

  it("a public client (no secret) is saved with clientAuth none, so its sign-in sends no secret", async () => {
    put({ clientId: null, signIn: signIn({ clientAuth: "client_secret_post" }) });
    await exec(build(keyManager).app, { connector: "crm", clientId: "pub-1", hasClientSecret: false });
    expect(mockRows.get("id-crm").signIn.clientAuth).toBe("none");
    expect(mockRows.get("id-crm").clientSecretVariable).toBeNull();
  });

  it("a client with a secret on a connector set to none gets the first secret method the server lists, else client_secret_post", async () => {
    put({ clientId: null, signIn: signIn({ clientAuth: "none", clientAuthMethods: ["none", "client_secret_basic"] }) });
    await exec(build(keyManager).app, call);
    expect(mockRows.get("id-crm").signIn.clientAuth).toBe("client_secret_basic");
    put({ clientId: null, signIn: signIn({ clientAuth: "none" }) });
    await exec(build(keyManager).app, call);
    expect(mockRows.get("id-crm").signIn.clientAuth).toBe("client_secret_post");
    put({ clientId: null, signIn: signIn({ clientAuth: "client_secret_basic" }) });
    await exec(build(keyManager).app, call);
    expect(mockRows.get("id-crm").signIn.clientAuth).toBe("client_secret_basic");
  });

  it("stores the client id, binds CONNECTOR_<NAME>_CLIENT_SECRET and the scopes", async () => {
    put({ clientId: null });
    const out: any = await exec(build(keyManager).app, call);
    expect(out.type).toBe("sidekick_connector_app");
    const saved = mockRows.get("id-crm");
    expect(saved.clientId).toBe("client-9");
    expect(saved.clientSecretVariable).toBe("CONNECTOR_CRM_CLIENT_SECRET");
    expect(saved.signIn.scopes).toEqual(["read"]);
    expect(out.waitsFor).toContain("first_sign_in");
  });
});

describe("sidekick_connector_tools", () => {
  const server = (tools: any[]) => ({ listTools: jest.fn(async () => tools), callTool: jest.fn() });

  it("returns exactly the Connect output when the person has no connection", async () => {
    put();
    (accessTokenFor as jest.Mock).mockResolvedValue(null);
    const out: any = await exec(build(nobody).tools, { connector: "crm" });
    expect(Object.keys(out).sort()).toEqual(["oauth", "result"]);
    expect(out.oauth).toEqual({ authorizationUrl: "https://auth.example.com/authorize?state=abc" });
    expect(authorizationUrlFor).toHaveBeenCalledWith(expect.objectContaining({ name: "crm" }), 7);
    expect(createMcpClient).not.toHaveBeenCalled();
  });

  const stored = (tools: any[]) => ({ tools, by: "3", at: "2026-12-01T10:00:00.000Z" });

  it("returns the stored snapshot, not the Connect output, when the person has no connection but a snapshot exists", async () => {
    put({
      snapshot: stored([snap("a", { readOnlyHint: true }), snap("b")]),
      tools: { a: pinned("a"), b: pinned("b", { changesData: true }) },
    });
    (accessTokenFor as jest.Mock).mockResolvedValue(null);
    const out: any = await exec(build(superAdmin).tools, { connector: "crm" });
    expect(out.type).toBe("sidekick_connector_tools");
    expect(out.source).toBe("stored");
    expect(out).not.toHaveProperty("storedBy");
    expect(out.storedAt).toBe("2026-12-01T10:00:00.000Z");
    expect(out.oauth).toEqual({ authorizationUrl: "https://auth.example.com/authorize?state=abc" });
    expect(out.tools.map((t: any) => t.name)).toEqual(["a", "b"]);
    expect(out.result).toContain("another person");
    expect(out.result).toContain("2026-12-01");
    expect(out.result).toContain("connect");
    expect(createMcpClient).not.toHaveBeenCalled();
    noSecret(out);
  });

  it("returns the stored snapshot when the saved token is rejected and a snapshot exists", async () => {
    put({ snapshot: stored([snap("a")]) });
    (createMcpClient as jest.Mock).mockReturnValue({
      listTools: jest.fn(async () => {
        throw new McpCallError("unauthorized", "401", 401);
      }),
    });
    const out: any = await exec(build().tools, { connector: "crm" });
    expect(forgetToken).toHaveBeenCalledWith("id-crm", 7);
    expect(out.source).toBe("stored");
    expect(out.oauth).toEqual({ authorizationUrl: "https://auth.example.com/authorize?state=abc" });
    expect(out.tools.map((t: any) => t.name)).toEqual(["a"]);
  });

  it("does not serve a stored snapshot behind a connector that is not reachable", async () => {
    put({ snapshot: stored([snap("a")]), clientId: null });
    (accessTokenFor as jest.Mock).mockResolvedValue(null);
    const out: any = await exec(build().tools, { connector: "crm" });
    expect(out.type).toBe("sidekick_error");
    expect(out).not.toHaveProperty("tools");
    (loadApprovedHosts as jest.Mock).mockResolvedValue([]);
    put({ snapshot: stored([snap("a")]) });
    expect(((await exec(build().tools, { connector: "crm" })) as any).type).toBe("sidekick_error");
  });

  it("marks a live list with source live", async () => {
    put();
    (createMcpClient as jest.Mock).mockReturnValue(server([{ name: "a", description: "a description", inputSchema: { type: "object" } }]));
    const out: any = await exec(build().tools, { connector: "crm" });
    expect(out.source).toBe("live");
    expect(out).not.toHaveProperty("storedBy");
  });

  it("gives the saved setting per tool: reads, changes, off and null for an unreviewed tool", async () => {
    put({
      snapshot: stored([snap("r"), snap("c"), snap("o"), snap("n")]),
      tools: { r: pinned("r"), c: pinned("c", { changesData: true }), o: pinned("o", { enabled: false, changesData: true }) },
    });
    (accessTokenFor as jest.Mock).mockResolvedValue(null);
    const out: any = await exec(build().tools, { connector: "crm" });
    const setting = Object.fromEntries(out.tools.map((t: any) => [t.name, t.setting]));
    expect(setting).toEqual({ r: "reads", c: "changes", o: "off", n: null });
  });

  // Found on a real server (HubSpot): the full definitions of every tool made the result larger than a
  // tool result may be, it was cut, and the review could not start.
  it("stays small for a server with many large tools, and stores every definition in full", async () => {
    const properties = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`input_${i}`, { type: "string", description: "p".repeat(400) }]));
    const many = Array.from({ length: 80 }, (_, i) => ({
      name: `tool_${i}`,
      description: `Tool number ${i}.\n\n${"x".repeat(2500)}`,
      inputSchema: { type: "object", properties },
    }));
    put();
    (createMcpClient as jest.Mock).mockReturnValue(server(many));
    const out: any = await exec(build().tools, { connector: "crm" });
    expect(out.tools).toHaveLength(80);
    expect(out.total).toBe(80);
    expect(JSON.stringify(out).length).toBeLessThan(25_000);
    expect(out.tools[3].summary.startsWith("Tool number 3. xxx")).toBe(true);
    expect(out.tools[3].summary.length).toBeLessThanOrEqual(161);
    expect(JSON.stringify(out)).not.toContain("pppp");
    expect(out.result).toContain("80 descriptions are longer than 2000 characters");
    expect(out.result).toContain("review card");
    const stored = mockRows.get("id-crm").snapshot.tools;
    expect(stored).toHaveLength(80);
    expect(stored[0].description).toHaveLength(`Tool number 0.\n\n`.length + 2500);
    expect(Object.keys(stored[0].inputSchema.properties)).toHaveLength(30);
    noSecret(out);
  });

  it("lists at most 300 tools to the model and says the card shows all", async () => {
    put();
    (createMcpClient as jest.Mock).mockReturnValue(server(Array.from({ length: 301 }, (_, i) => ({ name: `t${i}`, description: "d", inputSchema: { type: "object" } }))));
    const out: any = await exec(build().tools, { connector: "crm" });
    expect(out.tools).toHaveLength(300);
    expect(out.total).toBe(301);
    expect(out.result).toContain("Only the first 300 are listed here; the review card shows all 301.");
    expect(mockRows.get("id-crm").snapshot.tools).toHaveLength(301);
  });

  it("contacts nothing while the address is not allowed", async () => {
    (loadApprovedHosts as jest.Mock).mockResolvedValue([]);
    put();
    const out: any = await exec(build().tools, { connector: "crm" });
    expect(out.type).toBe("sidekick_error");
    expect(accessTokenFor).not.toHaveBeenCalled();
    expect(createMcpClient).not.toHaveBeenCalled();
  });

  it("stores the snapshot with fingerprints and the read-only hint and lists the states", async () => {
    put({ tools: { known: pinned("known"), moved: pinned("moved") } });
    (createMcpClient as jest.Mock).mockReturnValue(
      server([
        { name: "known", description: "known description", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
        { name: "moved", description: "a different description", inputSchema: { type: "object" } },
        { name: "fresh", description: "x".repeat(500), inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
      ]),
    );
    const out: any = await exec(build(nobody).tools, { connector: "crm" });
    expect(out.type).toBe("sidekick_connector_tools");
    const byName = Object.fromEntries(out.tools.map((t: any) => [t.name, t]));
    expect(byName.known.state).toBe("reviewed");
    expect(byName.known.readOnlyHint).toBe(true);
    expect(byName.moved.state).toBe("changed");
    expect(byName.fresh.state).toBe("new");
    expect(byName.fresh.readOnlyHint).toBe(false);
    // The model gets a short overview only: the start of the description, no fingerprint, no inputs.
    expect(byName.fresh.summary).toBe(`${"x".repeat(160)}…`);
    expect(byName.known.summary).toBe("known description");
    expect(Object.keys(byName.fresh).sort()).toEqual(["name", "readOnlyHint", "setting", "state", "summary"]);
    expect(out.total).toBe(3);
    expect(mockRows.get("id-crm").snapshot.tools[0].fingerprint).toBe(fingerprintTool(def("known")));
    expect(connectorStore.markChanged).toHaveBeenCalledWith(expect.anything(), "id-crm", "moved", expect.any(String));
    const snapshot = mockRows.get("id-crm").snapshot;
    expect(snapshot.tools.map((t: any) => t.name)).toEqual(["known", "moved", "fresh"]);
    expect(snapshot.tools[0].readOnlyHint).toBe(true);
    expect(snapshot.tools[1].readOnlyHint).toBeUndefined();
    expect(out.waitsFor).toContain("review");
    noSecret(out);
  });

  it("forgets a rejected token and returns the Connect output", async () => {
    put();
    (createMcpClient as jest.Mock).mockReturnValue({
      listTools: jest.fn(async () => {
        throw new McpCallError("unauthorized", "401", 401);
      }),
    });
    const out: any = await exec(build().tools, { connector: "crm" });
    expect(forgetToken).toHaveBeenCalledWith("id-crm", 7);
    expect(Object.keys(out).sort()).toEqual(["oauth", "result"]);
  });

  it("keeps the token on 403 and says the account may not do this", async () => {
    put();
    (createMcpClient as jest.Mock).mockReturnValue({
      listTools: jest.fn(async () => {
        throw new McpCallError("forbidden", "403", 403);
      }),
    });
    const out: any = await exec(build().tools, { connector: "crm" });
    expect(forgetToken).not.toHaveBeenCalled();
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("may not");
  });
});

describe("who can take the next step", () => {
  const all: any = ["address", "app_details", "first_sign_in", "review"];

  // Found on a live instance: a super admin was told "a super admin has to review the tools" and asked where to do that.
  it("tells a super admin they can review now, and which tool shows the card", () => {
    const text = whoCanApprove(["review"], { hosts: true, keys: true });
    expect(text).toContain("The person in this chat is a super admin");
    expect(text).toContain("sidekick_connector_review");
    expect(text).not.toContain("needs a super admin");
  });

  it("tells everyone else that they cannot, and that there is no screen for it", () => {
    const text = whoCanApprove(["review"], { hosts: false, keys: true });
    expect(text).toContain("the person in this chat is not one");
    expect(text).toContain("There is no screen for it");
  });

  it("says for each step whether this person can take it", () => {
    const keysOnly = whoCanApprove(all, { hosts: false, keys: true });
    expect(keysOnly).toContain("Allowing the address needs a super admin; the person in this chat is not one.");
    expect(keysOnly).toContain("may manage keys and can give the app details now");
    expect(keysOnly).toContain("The first sign-in can be done by anyone");
    const neither = whoCanApprove(["app_details"], { hosts: false, keys: false });
    expect(neither).toContain("the person in this chat may not");
  });

  it("without a person it stays general, and nothing waiting says so", () => {
    expect(whoCanApprove(["review"])).toBe("Reviewing the tools needs a super admin.");
    expect(whoCanApprove([], { hosts: true, keys: true })).toBe("Nothing is waiting.");
  });

  it("the tool list of a connector waiting for review tells a super admin to open the card", async () => {
    put({ snapshot: { tools: [snap("a")], by: "7", at: "x" } });
    (accessTokenFor as jest.Mock).mockResolvedValue(null);
    const asAdmin: any = await exec(build(superAdmin).tools, { connector: "crm" });
    expect(asAdmin.waitsFor).toContain("review");
    expect(asAdmin.whoCanApprove).toContain("can review the tools right now");
    const asOther: any = await exec(build(keyManager).tools, { connector: "crm" });
    expect(asOther.whoCanApprove).toContain("the person in this chat is not one");
  });
});

describe("sidekick_connector_review", () => {
  const card = (tools: Record<string, { choice: string; fingerprint: string }>) => ({ v: 1, kind: "connector_review", tools });
  const withSnapshot = (extra: any = {}) =>
    put({
      snapshot: { tools: [snap("a", { readOnlyHint: true }), snap("b"), snap("c")], by: "7", at: "x" },
      ...extra,
    });
  const fps = { a: snap("a").fingerprint, b: snap("b").fingerprint, c: snap("c").fingerprint };

  it("shows a card only to a super admin and refuses anyone else", async () => {
    withSnapshot();
    await expect(build(superAdmin).review.needsApprovalFn?.({} as any, opts as any)).resolves.toBe(true);
    await expect(build(keyManager).review.needsApprovalFn?.({} as any, opts as any)).resolves.toBe(false);
    const out: any = await exec(build(keyManager).review, {
      connector: "crm",
      fingerprints: fps,
      integrationReview: card({ a: { choice: "reads", fingerprint: fps.a } }),
    });
    expect(out.type).toBe("sidekick_no_access");
    expect(mockRows.get("id-crm").tools).toEqual({});
  });

  it("pins nothing without a card decision", async () => {
    withSnapshot();
    const out: any = await exec(build().review, { connector: "crm", fingerprints: fps });
    expect(out.type).toBe("sidekick_error");
    expect(mockRows.get("id-crm").tools).toEqual({});
  });

  it("pins exactly the card's choices, leaves other tools as they were and clears a changed mark", async () => {
    withSnapshot({ tools: { c: pinned("c", { changesData: true, changed: { fingerprint: "zzz", at: "t" } }), other: pinned("other") } });
    const out: any = await exec(build().review, {
      connector: "crm",
      fingerprints: fps,
      integrationReview: card({
        a: { choice: "reads", fingerprint: fps.a },
        b: { choice: "off", fingerprint: fps.b },
        c: { choice: "changes", fingerprint: fps.c },
      }),
    });
    expect(out.type).toBe("sidekick_connector_review");
    const tools = mockRows.get("id-crm").tools;
    expect(tools.a).toMatchObject({ changesData: false, enabled: true, fingerprint: fps.a, description: "a description", reviewed: { by: "7" } });
    expect(tools.b).toMatchObject({ changesData: true, enabled: false });
    expect(tools.c).toMatchObject({ changesData: true, enabled: true, fingerprint: fps.c });
    expect(tools.c.changed).toBeUndefined();
    expect(tools.other).toEqual(pinned("other"));
    expect(out.pinned).toEqual([
      { name: "a", choice: "reads" },
      { name: "b", choice: "off" },
      { name: "c", choice: "changes" },
    ]);
  });

  it("does not take a choice from the model's input", async () => {
    withSnapshot();
    const out: any = await exec(build().review, {
      connector: "crm",
      fingerprints: fps,
      choices: { a: "reads" },
      integrationReview: { v: 1, kind: "integration_review", reviewed: {} },
    });
    expect(out.type).toBe("sidekick_error");
    expect(mockRows.get("id-crm").tools).toEqual({});
  });

  it("refuses fingerprints that no longer match the snapshot as changed and saves nothing", async () => {
    withSnapshot();
    const stale = { ...fps, b: "old-fingerprint" };
    const out: any = await exec(build().review, {
      connector: "crm",
      fingerprints: stale,
      integrationReview: card({ a: { choice: "reads", fingerprint: fps.a }, b: { choice: "reads", fingerprint: "old-fingerprint" } }),
    });
    expect(out.type).toBe("sidekick_changed_meanwhile");
    expect(mockRows.get("id-crm").tools).toEqual({});
  });

  it("saves what the card chose from the stored list; the model passes only the connector's name", async () => {
    withSnapshot();
    const out: any = await exec(build().review, {
      connector: "crm",
      integrationReview: card({ a: { choice: "reads", fingerprint: fps.a }, b: { choice: "off", fingerprint: fps.b } }),
    });
    expect(out.type).toBe("sidekick_connector_review");
    expect(Object.keys(mockRows.get("id-crm").tools).sort()).toEqual(["a", "b"]);
    expect(mockRows.get("id-crm").tools.b.enabled).toBe(false);
  });

  it("refuses a card choice for a tool that is not in the stored list, and saves nothing", async () => {
    withSnapshot();
    const out: any = await exec(build().review, {
      connector: "crm",
      integrationReview: card({ a: { choice: "reads", fingerprint: fps.a }, ghost: { choice: "reads", fingerprint: "f" } }),
    });
    expect(out.type).toBe("sidekick_changed_meanwhile");
    expect(mockRows.get("id-crm").tools).toEqual({});
  });
});

describe("sidekick_connector_test", () => {
  const live = (over: any = {}) => ({
    listTools: jest.fn(async () => [def("lookup")]),
    callTool: jest.fn(async () => ({ text: `found 3 rows ${TOKEN}`, isError: false, droppedParts: 0 })),
    ...over,
  });
  const reviewed = (extra: any = {}) => put({ tools: { lookup: pinned("lookup", extra) } });

  it("calls a reviewed reading tool with one fresh client, sends the model's input and redacts the token", async () => {
    reviewed();
    const client = live();
    (createMcpClient as jest.Mock).mockReturnValue(client);
    const out: any = await exec(build(nobody).test, { connector: "crm", tool: "lookup", input: { q: "x" } });
    expect(createMcpClient).toHaveBeenCalledTimes(1);
    expect(client.callTool).toHaveBeenCalledWith("lookup", { q: "x" });
    expect(out.type).toBe("sidekick_connector_test");
    expect(out.result).toContain("found 3 rows");
    noSecret(out);
  });

  it.each([
    ["not reviewed", () => put(), "has not been reviewed"],
    ["off", () => put({ tools: { lookup: pinned("lookup", { enabled: false }) } }), "switched off"],
    ["marked changed", () => put({ tools: { lookup: pinned("lookup", { changed: { fingerprint: "z", at: "t" } }) } }), "changed by the provider"],
    ["changing data", () => put({ tools: { lookup: pinned("lookup", { changesData: true }) } }), "changes data"],
  ])("refuses a tool that is %s without contacting the server", async (_n, setup, words) => {
    setup();
    const out: any = await exec(build().test, { connector: "crm", tool: "lookup" });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain(words);
    expect(createMcpClient).not.toHaveBeenCalled();
  });

  it("refuses to call a tool the provider changed after review and marks it", async () => {
    reviewed();
    const client = live({ listTools: jest.fn(async () => [def("lookup", "now it does something else")]) });
    (createMcpClient as jest.Mock).mockReturnValue(client);
    const out: any = await exec(build().test, { connector: "crm", tool: "lookup" });
    expect(out.type).toBe("sidekick_error");
    expect(client.callTool).not.toHaveBeenCalled();
    expect(connectorStore.markChanged).toHaveBeenCalled();
  });

  it("cuts a long answer", async () => {
    reviewed();
    (createMcpClient as jest.Mock).mockReturnValue(live({ callTool: jest.fn(async () => ({ text: "y".repeat(20000), isError: false, droppedParts: 0 })) }));
    const out: any = await exec(build().test, { connector: "crm", tool: "lookup" });
    expect(out.truncated).toBe(true);
    expect(out.result.length).toBeLessThan(8300);
  });

  it("forgets a rejected token and returns the Connect output", async () => {
    reviewed();
    (createMcpClient as jest.Mock).mockReturnValue(
      live({
        listTools: jest.fn(async () => {
          throw new McpCallError("unauthorized", "401", 401);
        }),
      }),
    );
    const out: any = await exec(build().test, { connector: "crm", tool: "lookup" });
    expect(forgetToken).toHaveBeenCalledWith("id-crm", 7);
    expect(Object.keys(out).sort()).toEqual(["oauth", "result"]);
  });

  it("keeps the token on 403", async () => {
    reviewed();
    (createMcpClient as jest.Mock).mockReturnValue(
      live({
        listTools: jest.fn(async () => {
          throw new McpCallError("forbidden", "403", 403);
        }),
      }),
    );
    const out: any = await exec(build().test, { connector: "crm", tool: "lookup" });
    expect(forgetToken).not.toHaveBeenCalled();
    expect(out.result).toContain("may not");
  });

  it("returns the Connect output without a connection", async () => {
    reviewed();
    (accessTokenFor as jest.Mock).mockResolvedValue(null);
    const out: any = await exec(build().test, { connector: "crm", tool: "lookup" });
    expect(Object.keys(out).sort()).toEqual(["oauth", "result"]);
    expect(createMcpClient).not.toHaveBeenCalled();
  });
});

describe("sidekick_connector_remove", () => {
  it("removes the connector after a super admin's card", async () => {
    put();
    await expect(build(superAdmin).remove.needsApprovalFn?.({} as any, opts as any)).resolves.toBe(true);
    const out: any = await exec(build(superAdmin).remove, { connector: "crm" });
    expect(out.type).toBe("sidekick_connector_remove");
    expect(connectorStore.remove).toHaveBeenCalledWith(expect.anything(), "id-crm");
    expect(mockRows.size).toBe(0);
  });

  it("deletes exactly the variable CONNECTOR_<NAME>_CLIENT_SECRET and no other", async () => {
    put({ clientSecretVariable: "CONNECTOR_CRM_CLIENT_SECRET" });
    const out: any = await exec(build(superAdmin).remove, { connector: "crm" });
    expect(out.type).toBe("sidekick_connector_remove");
    expect(deletedVariables).toEqual(["CONNECTOR_CRM_CLIENT_SECRET"]);
    expect(variables).toHaveProperty("CRM_SECRET");
    expect(variables).toHaveProperty("OPENAI_API_KEY");
    expect(out.result).not.toMatch(/could not be deleted/);
  });

  it("says so in plain words when the client secret could not be deleted", async () => {
    put();
    failVariableDelete = true;
    const out: any = await exec(build(superAdmin).remove, { connector: "crm" });
    expect(out.type).toBe("sidekick_connector_remove");
    expect(mockRows.size).toBe(0);
    expect(out.result).toContain("The stored client secret CONNECTOR_CRM_CLIENT_SECRET could not be deleted");
    expect(out.result).not.toContain("db down");
  });

  it("refuses everyone else without a card", async () => {
    put();
    await expect(build(keyManager).remove.needsApprovalFn?.({} as any, opts as any)).resolves.toBe(false);
    const out: any = await exec(build(keyManager).remove, { connector: "crm" });
    expect(out.type).toBe("sidekick_no_access");
    expect(connectorStore.remove).not.toHaveBeenCalled();
  });
});

describe("every tool", () => {
  it("is refused without a signed-in person", async () => {
    const t = build(null as unknown as User);
    for (const tool of [t.propose, t.app, t.tools, t.review, t.test, t.remove]) {
      const out: any = await exec(tool, { name: "crm", description: "d", url: "https://mcp.example.com/mcp", connector: "crm", clientId: "x", fingerprints: {}, tool: "t" });
      expect(out.type).toBe("sidekick_no_access");
    }
  });
});

describe("the card decisions are read from the answered cards only", () => {
  const part = (tool: string, approved: boolean, reason: unknown, id = "c1") => ({
    type: `tool-${tool}`,
    toolCallId: id,
    state: "approval-responded",
    approval: { id: "a", approved, reason: typeof reason === "string" ? reason : JSON.stringify(reason) },
  });
  const messages = (parts: any[]) => [{ id: "m", role: "assistant", parts }] as any;

  it("reads propose and review decisions and ignores denied or malformed ones", () => {
    const m = messages([
      part("sidekick_connector_propose", true, { v: 1, kind: "connector_propose", hosts: ["A.Example.com", 5] }, "p"),
      part("sidekick_connector_review", true, { v: 1, kind: "connector_review", tools: { a: { choice: "reads", fingerprint: "f" }, b: { choice: "bogus", fingerprint: "f" } } }, "r"),
      part("sidekick_connector_review", false, { v: 1, kind: "connector_review", tools: {} }, "denied"),
      part("sidekick_connector_propose", true, "not json", "bad"),
    ]);
    const map = collectIntegrationReviews(m);
    expect(map.get("p")).toEqual({ v: 1, kind: "connector_propose", hosts: ["a.example.com"] });
    expect(map.get("r")).toEqual({ v: 1, kind: "connector_review", tools: { a: { choice: "reads", fingerprint: "f" } } });
    expect(map.has("denied")).toBe(false);
    expect(map.has("bad")).toBe(false);
  });

  it("does not take a card's decision for another tool's part", () => {
    const m = messages([part("sidekick_connector_remove", true, { v: 1, kind: "connector_propose", hosts: ["x.com"] }, "x")]);
    expect(collectIntegrationReviews(m).size).toBe(0);
  });
});
