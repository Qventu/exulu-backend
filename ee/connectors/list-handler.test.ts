const mockAuthenticate = jest.fn();
const mockListByUser = jest.fn();
const mockList = jest.fn();
const mockHosts = jest.fn();
const mockGet = jest.fn();

jest.mock("@SRC/postgres/client", () => ({ postgresClient: async () => ({ db: {} }) }));
jest.mock("@SRC/validators/requests", () => ({
  requestValidators: { authenticate: (...a: any[]) => mockAuthenticate(...a) },
}));
jest.mock("@SRC/exulu/auth/credential-store", () => ({
  credentialStore: { listByUser: (...a: any[]) => mockListByUser(...a) },
}));
jest.mock("./store", () => ({
  ...jest.requireActual("./store"),
  connectorStore: { list: (...a: any[]) => mockList(...a), get: (...a: any[]) => mockGet(...a) },
}));
jest.mock("@EE/invoke-skills/skill-actions/approvals", () => ({
  loadApprovedHosts: (...a: any[]) => mockHosts(...a),
}));

import { handleConnectorList, handleConnectorReviewList } from "./list-handler";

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
    expect(Object.keys(c).sort()).toEqual(["connected", "description", "id", "name", "ready", "tools", "waitsFor"]);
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

  it("names the setup steps a connector still waits for, and none when it is ready", async () => {
    mockList.mockResolvedValue([
      connector({ tools: { list_issues: pinned() }, snapshot: { tools: [{ name: "list_issues", description: "d", inputSchema: {}, fingerprint: "fp" }, { name: "fresh", description: "d", inputSchema: {}, fingerprint: "f2" }], by: "7", at: "x" } }),
      connector({ id: "22222222-2222-4222-8222-222222222222", name: "wiki", tools: { a: pinned() }, snapshot: { tools: [{ name: "a", description: "d", inputSchema: {}, fingerprint: "fp" }], by: "7", at: "x" } }),
    ]);
    const res = mockRes();
    await handleConnectorList(req(), res);
    expect(res.body.connectors.map((c: any) => [c.name, c.ready, c.waitsFor])).toEqual([
      ["tracker", false, ["review"]],
      ["wiki", true, []],
    ]);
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

describe("handleConnectorReviewList", () => {
  const superAdmin = { error: false, user: { id: 7, super_admin: true } };
  const reviewReq = (connector?: unknown) => ({ headers: {}, params: {}, body: {}, query: connector === undefined ? {} : { connector } }) as any;
  const snapshotOf = (tools: any[], by = "7") => ({ tools, by, at: "2026-12-18T10:00:00.000Z" });
  const tool = (name: string, over: any = {}) => ({ name, description: `About ${name}`, inputSchema: { type: "object" }, fingerprint: `fp-${name}`, ...over });

  it("401s without a session and for a guest on the public surface", async () => {
    mockAuthenticate.mockResolvedValue({ error: true, code: 401, message: "no" });
    const res = mockRes();
    await handleConnectorReviewList(reviewReq("tracker"), res);
    expect(res.statusCode).toBe(401);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("403s for a person who is not a super admin, whatever their role is called", async () => {
    for (const user of [{ id: 7 }, { id: 7, super_admin: false, role: { name: "admin" } }]) {
      mockAuthenticate.mockResolvedValue({ error: false, user });
      const res = mockRes();
      await handleConnectorReviewList(reviewReq("tracker"), res);
      expect(res.statusCode).toBe(403);
    }
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("400s without a connector name and 404s for an unknown one", async () => {
    mockAuthenticate.mockResolvedValue(superAdmin);
    for (const bad of [undefined, "", ["a", "b"], "x".repeat(201)]) {
      const res = mockRes();
      await handleConnectorReviewList(reviewReq(bad), res);
      expect(res.statusCode).toBe(400);
    }
    mockGet.mockResolvedValue(undefined);
    const res = mockRes();
    await handleConnectorReviewList(reviewReq("nope"), res);
    expect(res.statusCode).toBe(404);
  });

  it("returns every tool of the stored list in the shown form, with state, saved setting and fingerprint", async () => {
    mockAuthenticate.mockResolvedValue(superAdmin);
    const properties = {
      query: { type: "string", description: "q".repeat(350), title: "HIDDEN" },
      deep: { type: "object", properties: { x: { type: "string", description: "NESTED" } } },
    };
    mockGet.mockResolvedValue(
      connector({
        tools: {
          kept: pinned({ fingerprint: "fp-kept" }),
          moved: pinned({ fingerprint: "old", changesData: true }),
          off: pinned({ fingerprint: "fp-off", enabled: false }),
        },
        snapshot: snapshotOf([
          tool("kept", { readOnlyHint: true }),
          tool("moved"),
          tool("off"),
          tool("fresh", { description: "x".repeat(2500), inputSchema: { type: "object", properties, required: ["query"] } }),
        ]),
      }),
    );
    const res = mockRes();
    await handleConnectorReviewList(reviewReq(" tracker "), res);
    expect(mockGet).toHaveBeenCalledWith(expect.anything(), "tracker");
    expect(res.statusCode).toBe(200);
    expect(res.body.connector).toEqual({ id: "11111111-1111-4111-8111-111111111111", name: "tracker" });
    expect(res.body.storedAt).toBe("2026-12-18T10:00:00.000Z");
    expect(res.body.own).toBe(true);
    const by = Object.fromEntries(res.body.tools.map((t: any) => [t.name, t]));
    expect(res.body.tools.map((t: any) => t.name)).toEqual(["kept", "moved", "off", "fresh"]);
    expect([by.kept.state, by.kept.setting, by.kept.readOnlyHint, by.kept.fingerprint]).toEqual(["reviewed", "reads", true, "fp-kept"]);
    expect([by.moved.state, by.moved.setting]).toEqual(["changed", "changes"]);
    expect([by.off.state, by.off.setting]).toEqual(["reviewed", "off"]);
    expect([by.fresh.state, by.fresh.setting]).toEqual(["new", null]);
    expect(by.fresh.description).toHaveLength(2000);
    expect(by.fresh.descriptionTruncated).toBe(true);
    expect(by.fresh.inputs).toEqual([
      { name: "query", type: "string", required: true, description: "q".repeat(300) },
      { name: "deep", type: "object", required: false, description: "" },
    ]);
    const text = JSON.stringify(res.body);
    for (const hidden of ["NESTED", "HIDDEN", "client-123", "TRACKER_SECRET", "auth.tracker.example", "mcp.tracker.example"]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("says when the list was stored by someone else, never by whom, and is empty before any list was stored", async () => {
    mockAuthenticate.mockResolvedValue(superAdmin);
    mockGet.mockResolvedValue(connector({ snapshot: snapshotOf([tool("a")], "99") }));
    const other = mockRes();
    await handleConnectorReviewList(reviewReq("tracker"), other);
    expect(other.body.own).toBe(false);
    expect(JSON.stringify(other.body)).not.toContain("99");
    mockGet.mockResolvedValue(connector({ snapshot: null }));
    const none = mockRes();
    await handleConnectorReviewList(reviewReq("tracker"), none);
    expect(none.body).toMatchObject({ ok: true, storedAt: null, own: false, tools: [] });
  });
});
