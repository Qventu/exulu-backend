import { connectorHosts, connectorStore, waitsFor } from "./store";
import type { Connector, PinnedTool } from "./types";
import { connectorIdOf, providerKeyOf } from "./types";

const stamp = { by: "1", at: "2026-12-18T00:00:00.000Z" };
const pinned = (over: Partial<PinnedTool> = {}): PinnedTool => ({
  description: "d",
  inputSchema: {},
  fingerprint: "f",
  changesData: false,
  enabled: true,
  reviewed: stamp,
  ...over,
});
const connector = (over: Partial<Connector> = {}): Connector => ({
  id: "11111111-1111-4111-8111-111111111111",
  name: "crm",
  description: "",
  url: "https://mcp.example.com/mcp",
  signIn: {
    authorizationEndpoint: "https://auth.example.com/authorize",
    tokenEndpoint: "https://auth.example.com/token",
    clientAuth: "none",
    scopes: [],
    resource: "https://mcp.example.com/mcp",
  },
  clientId: "client",
  clientSecretVariable: null,
  tools: { search: pinned() },
  snapshot: { tools: [{ name: "search", description: "d", inputSchema: {}, fingerprint: "f" }], by: "1", at: stamp.at },
  createdBy: "1",
  createdAt: "",
  updatedAt: "",
  ...over,
});
const APPROVED = ["mcp.example.com", "auth.example.com"];

describe("provider keys", () => {
  it("round-trips and ignores other providers", () => {
    expect(providerKeyOf("abc")).toBe("connector:abc");
    expect(connectorIdOf("connector:abc")).toBe("abc");
    expect(connectorIdOf("google")).toBeNull();
    expect(connectorIdOf("connector:")).toBeNull();
  });
});

describe("connectorHosts", () => {
  it("de-duplicates and lower-cases", () => {
    const c = connector({
      url: "https://MCP.Example.com/mcp",
      signIn: { ...connector().signIn!, tokenEndpoint: "https://Auth.example.com/token", registrationEndpoint: "https://auth.example.com/register" },
    });
    expect(connectorHosts(c)).toEqual(["mcp.example.com", "auth.example.com"]);
  });
  it("lists only the server before sign-in is known", () => {
    expect(connectorHosts({ url: "https://mcp.example.com/x", signIn: null })).toEqual(["mcp.example.com"]);
  });
});

describe("waitsFor", () => {
  it("waits for the address while a discovered host is not approved yet", () => {
    expect(waitsFor(connector({ pendingHosts: ["login.other.com"] }), APPROVED)).toEqual(["address"]);
  });
  it("is empty when ready", () => expect(waitsFor(connector(), APPROVED)).toEqual([]));
  it("waits for the address when a host is not approved", () => {
    expect(waitsFor(connector(), ["mcp.example.com"])).toEqual(["address"]);
    expect(waitsFor(connector(), ["MCP.example.com", "AUTH.example.com"])).toEqual([]);
  });
  it("waits for app details without sign-in or client id", () => {
    expect(waitsFor(connector({ signIn: null }), APPROVED)).toEqual(["app_details"]);
    expect(waitsFor(connector({ clientId: null }), APPROVED)).toEqual(["app_details"]);
  });
  it("waits for a first sign-in with no snapshot and no tools", () => {
    expect(waitsFor(connector({ snapshot: null, tools: {} }), APPROVED)).toEqual(["first_sign_in"]);
  });
  it("waits for review when the snapshot holds an unpinned tool", () => {
    const c = connector({
      snapshot: { tools: [{ name: "search", description: "d", inputSchema: {}, fingerprint: "f" }, { name: "delete", description: "d", inputSchema: {}, fingerprint: "g" }], by: "1", at: stamp.at },
    });
    expect(waitsFor(c, APPROVED)).toEqual(["review"]);
  });
  it("waits for review when a pinned tool changed", () => {
    const c = connector({ tools: { search: pinned({ changed: { fingerprint: "x", at: stamp.at } }) } });
    expect(waitsFor(c, APPROVED)).toEqual(["review"]);
  });
  it("lists several in setup order", () => {
    expect(waitsFor(connector({ signIn: null, snapshot: null, tools: {} }), [])).toEqual(["address", "app_details", "first_sign_in"]);
  });
});

/** A fake knex that records every call as `table.operation(args)`. */
const makeDb = (data: { agents?: any[]; connectorRow?: any } = {}) => {
  const log: Array<{ table: string; op: string; arg?: any }> = [];
  const builder = (table: string) => {
    const b: any = {
      where: (arg: any) => (log.push({ table, op: "where", arg }), b),
      select: () => (log.push({ table, op: "select" }), table === "agents" ? Promise.resolve(data.agents ?? []) : b),
      insert: (arg: any) => (log.push({ table, op: "insert", arg }), b),
      returning: () => Promise.resolve([{ id: "new", description: "", sign_in: null, tools: {}, snapshot: null, ...(log.find((l) => l.op === "insert")?.arg ?? {}) }]),
      update: (arg: any) => (log.push({ table, op: "update", arg }), b),
      del: () => (log.push({ table, op: "del" }), Promise.resolve(1)),
      first: () => Promise.resolve(data.connectorRow),
      forUpdate: () => b,
      then: (res: any, rej: any) => Promise.resolve(1).then(res, rej),
    };
    return b;
  };
  const db: any = (table: string) => builder(table);
  db.fn = { now: () => "now()" };
  db.transaction = async (fn: any) => fn(db);
  return { db, log };
};

describe("connectorStore.create", () => {
  const base = { name: "crm", description: "d", createdBy: "1" };
  it("stores a valid connector", async () => {
    const { db, log } = makeDb();
    const c = await connectorStore.create(db, { ...base, url: "https://mcp.example.com/mcp" });
    expect(c.name).toBe("crm");
    expect(c.url).toBe("https://mcp.example.com/mcp");
    expect(log.find((l) => l.op === "insert")?.arg).toMatchObject({ name: "crm", created_by: "1" });
  });
  it.each(["sidekick", "memory", "agentic", "create", "run", "read", "write", "bash", "internet"])("refuses the reserved name %s in plain words", async (name) => {
    const { db, log } = makeDb();
    await expect(connectorStore.create(db, { ...base, name, url: "https://mcp.example.com/mcp" })).rejects.toThrow(`The name "${name}" is reserved by the platform. Use another name for the connector.`);
    expect(log).toEqual([]);
  });
  it("refuses http", async () => {
    const { db, log } = makeDb();
    await expect(connectorStore.create(db, { ...base, url: "http://mcp.example.com/mcp" })).rejects.toThrow();
    expect(log).toEqual([]);
  });
  it("refuses credentials and fragments in the address", async () => {
    const { db } = makeDb();
    await expect(connectorStore.create(db, { ...base, url: "https://user:pw@mcp.example.com/" })).rejects.toThrow();
    await expect(connectorStore.create(db, { ...base, url: "https://mcp.example.com/#x" })).rejects.toThrow();
  });
  it("refuses a bad name", async () => {
    const { db } = makeDb();
    for (const name of ["Crm", "1crm", "c", "has-dash", "a".repeat(32)]) {
      await expect(connectorStore.create(db, { ...base, name, url: "https://mcp.example.com/" })).rejects.toThrow();
    }
  });
});

describe("connectorStore.remove", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  it("deletes tokens, strips agent rows and deletes the connector", async () => {
    const keep = { id: "other", type: "connector", config: {} };
    const { db, log } = makeDb({
      agents: [
        { id: "a1", tools: [{ id, type: "connector", config: {} }, { id, type: "function", config: {} }, keep] },
        { id: "a2", tools: JSON.stringify([keep]) },
        { id: "a3", tools: null },
      ],
    });
    await connectorStore.remove(db, id);
    expect(log).toContainEqual({ table: "user_credentials", op: "where", arg: { provider: `connector:${id}` } });
    expect(log).toContainEqual({ table: "user_credentials", op: "del" });
    const updates = log.filter((l) => l.table === "agents" && l.op === "update");
    expect(updates).toHaveLength(1);
    expect(JSON.parse(updates[0].arg.tools)).toEqual([{ id, type: "function", config: {} }, keep]);
    expect(log).toContainEqual({ table: "connectors", op: "del" });
  });
});
