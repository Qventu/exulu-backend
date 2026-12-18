jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn(async () => ({ db: {} })) }));
jest.mock("@SRC/skills/skill-access", () => ({ canAccessSkill: jest.fn(), resolveSkillByName: jest.fn(), filterReadableSkills: jest.fn(async () => []) }));
jest.mock("@EE/invoke-skills/skill-actions/load", () => ({
  loadRequestActions: jest.fn(async () => ({})),
  reloadRequestAction: jest.fn(),
  s3SkillFileStore: jest.fn(() => ({})),
}));
jest.mock("@EE/connectors/store", () => ({
  ...jest.requireActual("@EE/connectors/store"),
  connectorStore: { list: jest.fn() },
}));

import type { User } from "@EXULU_TYPES/models/user";
import { connectorStore } from "@EE/connectors/store";
import { addApprovedHosts } from "@EE/invoke-skills/skill-actions/approvals";

import { applyAgentChanges, AgentChangeError, agentChangesSchema, AGENT_CHANGE_KEYS } from "./agent-changes";
import { createSidekickIntegrationTools } from "./integration-tools";
import { storeVariableSecret } from "./secret-store";

const user = (extra: Partial<User> = {}): User => ({ id: 7, email: "a@example.com", role: { id: "r", name: "editor" }, ...extra }) as User;
const opts = { toolCallId: "c", messages: [] };

const connector = (over: any = {}) => ({
  id: "id-crm",
  name: "crm",
  description: "",
  url: "https://mcp.example.com/mcp",
  signIn: null,
  clientId: null,
  clientSecretVariable: null,
  tools: {},
  snapshot: null,
  createdBy: "1",
  createdAt: "",
  updatedAt: "",
  ...over,
});

describe("sidekick_integration_requests lists connectors", () => {
  const dbWithHosts = (hosts: string[]) => {
    const db: any = (_t: string) => ({ select: async () => [] });
    db.from = (_t: string) => ({
      where: () => ({
        first: async () => ({ config_value: JSON.stringify({ hosts: hosts.map((host) => ({ host, by: "1", at: "x" })) }) }),
      }),
    });
    return db;
  };
  const run = async (hosts: string[]) => {
    const [list] = createSidekickIntegrationTools({ user: user(), getDb: async () => dbWithHosts(hosts), store: {} as any });
    return (list as any).tool.execute({}, opts);
  };

  it("names what each waiting connector waits for and who can do it, and leaves skills untouched", async () => {
    (connectorStore.list as jest.Mock).mockResolvedValue([connector()]);
    const out: any = await run([]);
    expect(out.skills).toEqual([]);
    expect(out.connectors).toHaveLength(1);
    expect(out.connectors[0]).toMatchObject({ id: "id-crm", name: "crm", url: "https://mcp.example.com/mcp", waitsFor: ["address", "app_details", "first_sign_in"] });
    expect(out.connectors[0].whoCanApprove).toContain("super admin");
    expect(out.connectors[0].whoCanApprove).toContain("manage keys");
    expect(out.connectors[0].whoCanApprove).toContain("anyone who may use the Sidekick");
    expect(out.result).toContain("crm");
  });

  it("omits a connector that is ready and keeps the old sentence when nothing waits", async () => {
    const t = { description: "", inputSchema: {}, fingerprint: "f", changesData: false, enabled: true, reviewed: { by: "1", at: "x" } };
    (connectorStore.list as jest.Mock).mockResolvedValue([
      connector({
        signIn: { authorizationEndpoint: "https://mcp.example.com/a", tokenEndpoint: "https://mcp.example.com/t", clientAuth: "none", scopes: [], resource: "r" },
        clientId: "c",
        tools: { a: t },
      }),
    ]);
    const out: any = await run(["mcp.example.com"]);
    expect(out.connectors).toEqual([]);
    expect(out.result).toContain("Nothing is waiting");
  });

  it("lists waiting connectors without file storage and keeps the no-storage note for skills", async () => {
    (connectorStore.list as jest.Mock).mockResolvedValue([connector()]);
    const [list] = createSidekickIntegrationTools({ user: user(), getDb: async () => dbWithHosts([]), config: {} as any });
    const out: any = await (list as any).tool.execute({}, opts);
    expect(out.type).toBe("sidekick_integration_requests");
    expect(out.skills).toEqual([]);
    expect(out.connectors.map((c: any) => c.name)).toEqual(["crm"]);
    expect(out.result).toContain("1 connector waits");
    expect(out.result).toContain("File storage is not set up on this instance, so the actions of a skill cannot be read.");
  });

  it("still lists the skills when the connectors cannot be read", async () => {
    (connectorStore.list as jest.Mock).mockRejectedValue(new Error("db down"));
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const out: any = await run([]);
    expect(out.type).toBe("sidekick_integration_requests");
    expect(out.connectors).toEqual([]);
    jest.restoreAllMocks();
  });
});

describe("agent changes: connectors", () => {
  const ref = (over: any = {}) => ({ id: "id-crm", name: "crm", waitsFor: [], tools: ["lookup", "search"], ...over });
  const current = (tools: any[] = []) => ({ id: "a1", name: "A", tools });

  it("attaches a ready connector as an agent tools row of type connector", () => {
    const out = applyAgentChanges(current(), { connectors: { attach: [{ id: "crm" }] } }, { connectors: { crm: ref() } });
    expect(out.changed).toEqual(["connectors"]);
    expect(out.patch.tools).toEqual([{ id: "id-crm", type: "connector", name: "crm", config: [] }]);
  });

  it("limits the tools with a tools row the per-turn builder reads", () => {
    const out = applyAgentChanges(current(), { connectors: { attach: [{ id: "crm", tools: ["lookup"] }] } }, { connectors: { crm: ref() } });
    expect(out.patch.tools[0].config).toEqual([{ name: "tools", variable: "", type: "string", value: "lookup" }]);
  });

  it("refuses a connector that is not ready, in words, and an unknown tool or connector", () => {
    expect(() => applyAgentChanges(current(), { connectors: { attach: [{ id: "crm" }] } }, { connectors: { crm: ref({ waitsFor: ["review"] }) } })).toThrow(/not ready yet/);
    expect(() => applyAgentChanges(current(), { connectors: { attach: [{ id: "crm", tools: ["nope"] }] } }, { connectors: { crm: ref() } })).toThrow(/no reviewed tool named nope/);
    expect(() => applyAgentChanges(current(), { connectors: { attach: [{ id: "ghost" }] } }, { connectors: {} })).toThrow(AgentChangeError);
  });

  it("detaches by name and keeps other tools", () => {
    const tools = [{ id: "id-crm", type: "connector", name: "crm", config: [] }, { id: "x", type: "function", name: "x", config: [] }];
    const out = applyAgentChanges(current(tools), { connectors: { detach: ["crm"] } }, { connectors: { crm: ref() } });
    expect(out.patch.tools).toEqual([tools[1]]);
    expect(out.changed).toEqual(["connectors"]);
  });

  it("attaching one that is already there unchanged changes nothing", () => {
    const tools = [{ id: "id-crm", type: "connector", name: "crm", config: [] }];
    const out = applyAgentChanges(current(tools), { connectors: { attach: [{ id: "crm" }] } }, { connectors: { crm: ref() } });
    expect(out.patch).toEqual({});
    expect(out.changed).toEqual([]);
  });

  it("an empty tools list is refused, never read as every tool; leaving tools out means every reviewed tool", () => {
    expect(agentChangesSchema.safeParse({ connectors: { attach: [{ id: "crm", tools: [] }] } }).success).toBe(false);
    expect(agentChangesSchema.safeParse({ connectors: { attach: [{ id: "crm" }] } }).success).toBe(true);
    expect(() => applyAgentChanges(current(), { connectors: { attach: [{ id: "crm", tools: [] }] } }, { connectors: { crm: ref() } })).toThrow(AgentChangeError);
    const toolsField: any = (agentChangesSchema as any).shape.connectors.unwrap().shape.attach.unwrap().element.shape.tools;
    expect(toolsField.description).toMatch(/leave (it )?out[^.]*every reviewed tool/i);
  });

  it("is a declared change key and a valid change", () => {
    expect(AGENT_CHANGE_KEYS).toContain("connectors");
    expect(agentChangesSchema.safeParse({ connectors: { attach: [{ id: "crm", tools: ["a"] }], detach: ["old"] } }).success).toBe(true);
  });
});

describe("addApprovedHosts", () => {
  const makeDb = (start: any[]) => {
    let hosts = start;
    const written: any[] = [];
    const trx: any = {
      from: () => ({
        insert: () => ({ onConflict: () => ({ ignore: async () => undefined }) }),
        where: () => ({
          forUpdate: () => ({ first: async () => ({ config_value: JSON.stringify({ hosts }) }) }),
          update: async (patch: any) => {
            hosts = JSON.parse(patch.config_value).hosts;
            written.push(patch);
          },
        }),
      }),
    };
    return { db: { transaction: async (cb: any) => cb(trx) }, written, get hosts() { return hosts; } };
  };

  it("lets only a super admin add hosts, stamped, lower-cased and without duplicates", async () => {
    const h = makeDb([{ host: "a.com", by: "1", at: "x" }]);
    expect(await addApprovedHosts(h.db, ["B.com"], user())).toEqual([]);
    expect(h.written).toHaveLength(0);
    expect(await addApprovedHosts(h.db, ["B.com", "a.com", "b.com"], user({ super_admin: true }))).toEqual(["b.com"]);
    expect(h.hosts.map((x: any) => x.host)).toEqual(["a.com", "b.com"]);
    expect(h.hosts[1].by).toBe("7");
    expect(await addApprovedHosts(h.db, ["a.com"], user({ super_admin: true }))).toEqual([]);
  });
});

describe("storeVariableSecret", () => {
  const makeDb = (existing: boolean) => {
    const calls: any = {};
    const db: any = {
      from: () => ({
        where: () => ({ first: async () => (existing ? { name: "N" } : undefined), update: async (v: any) => void (calls.update = v) }),
        insert: async (v: any) => void (calls.insert = v),
      }),
    };
    return { db, calls };
  };

  it("inserts or replaces an encrypted variable and never keeps the plain value", async () => {
    const created = makeDb(false);
    await storeVariableSecret(created.db, "CONNECTOR_CRM_CLIENT_SECRET", "plain", (v) => `enc(${v})`);
    expect(created.calls.insert).toMatchObject({ name: "CONNECTOR_CRM_CLIENT_SECRET", value: "enc(plain)", encrypted: true, allow_skill_access: false });
    const replaced = makeDb(true);
    await storeVariableSecret(replaced.db, "CONNECTOR_CRM_CLIENT_SECRET", "plain", (v) => `enc(${v})`);
    expect(replaced.calls.update).toMatchObject({ value: "enc(plain)", encrypted: true });
  });

  it("throws a generic error without the value", async () => {
    const db: any = { from: () => ({ where: () => ({ first: async () => { throw new Error("boom plain"); } }) }) };
    await expect(storeVariableSecret(db, "CONNECTOR_CRM_CLIENT_SECRET", "plain", (v) => v)).rejects.toThrow("The key could not be stored.");
  });
});
