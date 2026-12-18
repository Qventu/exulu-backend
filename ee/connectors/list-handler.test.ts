const mockAuthenticate = jest.fn();
const mockListByUser = jest.fn();
const mockList = jest.fn();
const mockHosts = jest.fn();

jest.mock("@SRC/postgres/client", () => ({ postgresClient: async () => ({ db: {} }) }));
jest.mock("@SRC/validators/requests", () => ({
  requestValidators: { authenticate: (...a: any[]) => mockAuthenticate(...a) },
}));
jest.mock("@SRC/exulu/auth/credential-store", () => ({
  credentialStore: { listByUser: (...a: any[]) => mockListByUser(...a) },
}));
jest.mock("./store", () => ({
  ...jest.requireActual("./store"),
  connectorStore: { list: (...a: any[]) => mockList(...a) },
}));
jest.mock("@EE/invoke-skills/skill-actions/approvals", () => ({
  loadApprovedHosts: (...a: any[]) => mockHosts(...a),
}));

import { handleConnectorList } from "./list-handler";

const mockRes = () => {
  const res: any = { statusCode: 0, body: null };
  res.status = jest.fn((c: number) => ((res.statusCode = c), res));
  res.json = jest.fn((d: any) => ((res.body = d), res));
  return res;
};
const req = (headers: any = {}) => ({ headers, params: {}, body: {} }) as any;

const pinned = (over: any = {}) => ({
  description: "Reads things",
  inputSchema: { type: "object", secretish: true },
  fingerprint: "fp",
  changesData: false,
  enabled: true,
  reviewed: { by: "7", at: "2026-12-01" },
  ...over,
});
const connector = (over: any = {}) => ({
  id: "11111111-1111-4111-8111-111111111111",
  name: "tracker",
  description: "Issue tracker",
  url: "https://mcp.tracker.example/mcp",
  signIn: {
    authorizationEndpoint: "https://auth.tracker.example/authorize",
    tokenEndpoint: "https://auth.tracker.example/token",
    clientAuth: "none",
    scopes: [],
    resource: "https://mcp.tracker.example/mcp",
  },
  clientId: "client-123",
  clientSecretVariable: "TRACKER_SECRET",
  pendingHosts: [],
  tools: {
    list_issues: pinned(),
    create_issue: pinned({ description: "x".repeat(900), changesData: true }),
    off_tool: pinned({ enabled: false }),
    moved_tool: pinned({ changed: { fingerprint: "other", at: "2026-12-02" } }),
  },
  snapshot: { tools: [{ name: "list_issues", description: "d", inputSchema: {}, fingerprint: "fp" }, { name: "create_issue", description: "d", inputSchema: {}, fingerprint: "fp" }, { name: "off_tool", description: "d", inputSchema: {}, fingerprint: "fp" }, { name: "moved_tool", description: "d", inputSchema: {}, fingerprint: "fp" }, { name: "brand_new", description: "d", inputSchema: {}, fingerprint: "fp" }], by: "7", at: "2026-12-01" },
  createdBy: "7",
  createdAt: "a",
  updatedAt: "b",
  ...over,
});

beforeEach(() => {
  jest.resetAllMocks();
  mockAuthenticate.mockResolvedValue({ error: false, user: { id: 7 } });
  mockHosts.mockResolvedValue([{ host: "mcp.tracker.example" }, { host: "auth.tracker.example" }]);
  mockListByUser.mockResolvedValue([]);
});

describe("handleConnectorList", () => {
  it("401s without a session", async () => {
    mockAuthenticate.mockResolvedValue({ error: true, code: 401 });
    const res = mockRes();
    await handleConnectorList(req(), res);
    expect(res.statusCode).toBe(401);
    expect(mockList).not.toHaveBeenCalled();
  });

  it("401s for a guest on the public surface", async () => {
    const res = mockRes();
    await handleConnectorList(req({ "x-public-surface": "1" }), res);
    expect(res.statusCode).toBe(401);
    expect(mockList).not.toHaveBeenCalled();
  });

  it("returns the shape with only reviewed, enabled, unchanged tools", async () => {
    mockList.mockResolvedValue([connector()]);
    const res = mockRes();
    await handleConnectorList(req(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.ok).toBe(true);
    const [c] = res.body.connectors;
    expect(Object.keys(c).sort()).toEqual(["connected", "description", "id", "name", "ready", "tools"]);
    expect(c.name).toBe("tracker");
    expect(c.description).toBe("Issue tracker");
    expect(c.ready).toBe(false); // brand_new is not reviewed yet
    expect(c.tools.map((t: any) => t.toolName).sort()).toEqual(["tracker_create_issue", "tracker_list_issues"]);
    const create = c.tools.find((t: any) => t.toolName === "tracker_create_issue");
    expect(create.changesData).toBe(true);
    expect(create.name).toBe("create_issue");
    expect(create.description).toHaveLength(500);
    expect(Object.keys(create).sort()).toEqual(["changesData", "description", "name", "toolName"]);
  });

  it("is ready when nothing waits", async () => {
    mockList.mockResolvedValue([connector({ tools: { list_issues: pinned() }, snapshot: null })]);
    const res = mockRes();
    await handleConnectorList(req(), res);
    expect(res.body.connectors[0].ready).toBe(true);
  });

  it("never returns the forbidden fields", async () => {
    mockList.mockResolvedValue([connector({ pendingHosts: ["evil.example"] })]);
    const res = mockRes();
    await handleConnectorList(req(), res);
    const text = JSON.stringify(res.body);
    for (const forbidden of ["auth.tracker.example", "client-123", "TRACKER_SECRET", "secretish", "evil.example", "createdBy", "snapshot", "inputSchema", "signIn", "mcp.tracker.example", "fingerprint"]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("marks connected only when the caller has a stored token row", async () => {
    mockList.mockResolvedValue([connector()]);
    let res = mockRes();
    await handleConnectorList(req(), res);
    expect(res.body.connectors[0].connected).toBe(false);
    mockListByUser.mockResolvedValue([
      { provider: "connector:11111111-1111-4111-8111-111111111111", authType: "oauth", createdAt: 1, updatedAt: 2 },
    ]);
    res = mockRes();
    await handleConnectorList(req(), res);
    expect(res.body.connectors[0].connected).toBe(true);
    expect(mockListByUser).toHaveBeenCalledWith(7);
  });
});
