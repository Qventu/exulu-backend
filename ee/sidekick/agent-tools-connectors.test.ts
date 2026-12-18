const mockConnectors = new Map<string, any>();
let mockApproved: string[] = [];

jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn(async () => ({ db: {} })) }));
jest.mock("@EE/connectors/store", () => ({
  ...jest.requireActual("@EE/connectors/store"),
  connectorStore: { get: jest.fn(async (_db: any, ref: string) => mockConnectors.get(ref) ?? null) },
}));
jest.mock("@EE/invoke-skills/skill-actions/approvals", () => ({
  ...jest.requireActual("@EE/invoke-skills/skill-actions/approvals"),
  loadApprovedHosts: jest.fn(async () => mockApproved.map((host) => ({ host, by: "1", at: "x" }))),
}));

import { createSidekickAgentTools } from "./agent-tools";

const user = { id: 7, email: "a@example.com" };
const stamp = { by: "1", at: "x" };
const pin = (over: any = {}) => ({ description: "d", inputSchema: {}, fingerprint: "f", changesData: false, enabled: true, reviewed: stamp, ...over });
const ready = (over: any = {}) => ({
  id: "id-crm",
  name: "crm",
  url: "https://mcp.example.com/mcp",
  signIn: { authorizationEndpoint: "https://mcp.example.com/a", tokenEndpoint: "https://mcp.example.com/t", clientAuth: "none", scopes: [], resource: "r" },
  clientId: "c",
  clientSecretVariable: null,
  pendingHosts: [],
  tools: { lookup: pin(), search: pin(), off: pin({ enabled: false }) },
  snapshot: { tools: [{ name: "lookup" }, { name: "search" }, { name: "off" }].map((t) => ({ ...t, description: "", inputSchema: {}, fingerprint: "f" })), by: "1", at: "x" },
  ...over,
});

const run = jest.fn(async (_u: unknown, source: string, _v?: any) => {
  if (source.includes("agentById")) return { data: { agentById: { id: "a1", name: "A", tools: [] } } } as any;
  if (source.includes("agentsUpdateOneById")) return { data: { agentsUpdateOneById: { item: { id: "a1" } } } } as any;
  return { data: null } as any;
});
const update = () => createSidekickAgentTools({ run: run as any, readStoredToolIds: async () => [] }).find((t) => t.id === "sidekick_agent_update")!;
const exec = (changes: any) => (update() as any).tool.execute({ user, agentId: "a1", changes }, {}) as Promise<any>;
const sentTools = () => {
  const call = run.mock.calls.find((c) => String(c[1]).includes("agentsUpdateOneById"));
  return call ? JSON.parse(call[2].tools) : undefined;
};

beforeEach(() => {
  run.mockClear();
  mockConnectors.clear();
  mockApproved = ["mcp.example.com"];
});
const set = (c: any) => {
  mockConnectors.set(c.name, c);
  mockConnectors.set(c.id, c);
};

describe("connector attach through the real resolution", () => {
  it("attaches a ready connector with no tool subset", async () => {
    set(ready());
    const out = await exec({ connectors: { attach: [{ id: "crm" }] } });
    expect(out.type).toBe("sidekick_changed");
    expect(out.changed).toEqual(["connectors"]);
    expect(sentTools()).toEqual([{ id: "id-crm", type: "connector", name: "crm", config: [] }]);
  });

  it("attaches with a subset of reviewed tools", async () => {
    set(ready());
    await exec({ connectors: { attach: [{ id: "crm", tools: ["lookup"] }] } });
    expect(sentTools()[0].config).toEqual([{ name: "tools", variable: "", type: "string", value: "lookup" }]);
  });

  it.each([
    ["the address", () => set(ready({ pendingHosts: ["login.other.com"] }))],
    ["app details", () => set(ready({ clientId: null }))],
    ["first sign-in", () => set(ready({ snapshot: null, tools: {} }))],
    ["review", () => set(ready({ snapshot: { tools: [{ name: "extra", description: "", inputSchema: {}, fingerprint: "f" }], by: "1", at: "x" } }))],
  ])("refuses a connector that waits for %s, in words, and writes nothing", async (_n, setup) => {
    setup();
    const out = await exec({ connectors: { attach: [{ id: "crm" }] } });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("not ready yet");
    expect(sentTools()).toBeUndefined();
  });

  it("refuses the address wait when the server host is not approved", async () => {
    mockApproved = [];
    set(ready());
    const out = await exec({ connectors: { attach: [{ id: "crm" }] } });
    expect(out.result).toContain("address");
  });

  it("refuses an unknown connector", async () => {
    const out = await exec({ connectors: { attach: [{ id: "ghost" }] } });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("Unknown connector");
    expect(sentTools()).toBeUndefined();
  });

  it.each(["nope", "off"])("refuses the tool %s (not reviewed or off)", async (tool) => {
    set(ready());
    const out = await exec({ connectors: { attach: [{ id: "crm", tools: [tool] }] } });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain(`no reviewed tool named ${tool}`);
    expect(sentTools()).toBeUndefined();
  });

  it("refuses a connector with a tool marked changed (it waits for a new review)", async () => {
    set(ready({ tools: { lookup: pin({ changed: { fingerprint: "z", at: "t" } }) } , snapshot: { tools: [{ name: "lookup", description: "", inputSchema: {}, fingerprint: "f" }], by: "1", at: "x" } }));
    const out = await exec({ connectors: { attach: [{ id: "crm", tools: ["lookup"] }] } });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("review");
    expect(sentTools()).toBeUndefined();
  });
});
