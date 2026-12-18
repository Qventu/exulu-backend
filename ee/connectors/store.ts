import type { Knex } from "knex";
import {
  CONNECTOR_NAME_PATTERN,
  CONNECTOR_TOOL_TYPE,
  providerKeyOf,
  type Connector,
  type ConnectorWaitsFor,
} from "./types";

const TABLE = "connectors";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const parseJson = <T>(value: unknown, fallback: T): T => {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
};
const iso = (value: unknown): string => (value instanceof Date ? value.toISOString() : String(value ?? ""));

const fromRow = (row: any): Connector => ({
  id: row.id,
  name: row.name,
  description: row.description ?? "",
  url: row.url,
  signIn: parseJson(row.sign_in, null),
  clientId: row.client_id ?? null,
  clientSecretVariable: row.client_secret_variable ?? null,
  pendingHosts: parseJson<unknown[]>(row.pending_hosts, []).filter((h): h is string => typeof h === "string"),
  tools: parseJson(row.tools, {}),
  snapshot: parseJson(row.snapshot, null),
  createdBy: row.created_by,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});

const validateUrl = (text: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error("This is not a valid web address.");
  }
  if (parsed.protocol !== "https:") throw new Error("A connector address must start with https://.");
  if (parsed.username || parsed.password) throw new Error("A connector address must not contain a user name or password.");
  if (parsed.hash) throw new Error("A connector address must not contain a fragment.");
  return parsed.toString();
};

const hostOf = (address: string): string | null => {
  try {
    return new URL(address).hostname.toLowerCase();
  } catch {
    return null;
  }
};

/** Hosts the platform itself calls: the server's and, once known, the token and registration endpoints'. */
export const connectorHosts = (c: Pick<Connector, "url" | "signIn">): string[] => {
  const hosts = [c.url, c.signIn?.tokenEndpoint, c.signIn?.registrationEndpoint]
    .map((a) => (a ? hostOf(a) : null))
    .filter((h): h is string => !!h);
  return [...new Set(hosts)];
};

/** What a connector still waits for, in setup order; empty = ready. `approvedHosts` are lower-cased host names. */
export const waitsFor = (c: Connector, approvedHosts: string[]): ConnectorWaitsFor[] => {
  const approved = new Set(approvedHosts.map((h) => h.toLowerCase()));
  const waits: ConnectorWaitsFor[] = [];
  if (connectorHosts(c).some((h) => !approved.has(h)) || (c.pendingHosts ?? []).length > 0) waits.push("address");
  if (!c.signIn || !c.clientId) waits.push("app_details");
  if (!c.snapshot && Object.keys(c.tools).length === 0) waits.push("first_sign_in");
  const pinned = new Set(Object.keys(c.tools));
  const unreviewed = (c.snapshot?.tools ?? []).some((t) => !pinned.has(t.name));
  if (unreviewed || Object.values(c.tools).some((t) => t.changed)) waits.push("review");
  return waits;
};

const asRows = (r: any): any[] => (Array.isArray(r) ? r : (r?.rows ?? []));

/** Names a connector cannot take: its tool ids (`<name>_<tool>`) would look like platform tools the code keys on by prefix. */
export const RESERVED_CONNECTOR_NAMES = new Set(["sidekick", "memory", "agentic", "create", "run", "read", "write", "bash", "internet"]);

export const connectorStore = {
  async create(
    db: Knex,
    input: { name: string; description: string; url: string; createdBy: string },
  ): Promise<Connector> {
    if (!CONNECTOR_NAME_PATTERN.test(input.name)) {
      throw new Error("A connector name starts with a lower-case letter and has 2 to 31 lower-case letters, digits or underscores.");
    }
    if (RESERVED_CONNECTOR_NAMES.has(input.name)) {
      throw new Error(`The name "${input.name}" is reserved by the platform. Use another name for the connector.`);
    }
    const url = validateUrl(input.url);
    const rows = asRows(
      await db(TABLE)
        .insert({ name: input.name, description: input.description, url, created_by: input.createdBy })
        .returning("*"),
    );
    return fromRow(rows[0]);
  },

  async get(db: Knex, idOrName: string): Promise<Connector | null> {
    const q = db(TABLE);
    const row = await (UUID_PATTERN.test(idOrName) ? q.where({ id: idOrName }) : q.where({ name: idOrName })).first();
    return row ? fromRow(row) : null;
  },

  async list(db: Knex): Promise<Connector[]> {
    const rows = asRows(await db(TABLE).select("*").orderBy("name", "asc"));
    return rows.map(fromRow);
  },

  async update(
    db: Knex,
    id: string,
    patch: Partial<
      Pick<Connector, "description" | "signIn" | "clientId" | "clientSecretVariable" | "pendingHosts" | "tools" | "snapshot">
    >,
  ): Promise<Connector> {
    const set: Record<string, unknown> = { updated_at: db.fn.now() };
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.signIn !== undefined) set.sign_in = patch.signIn === null ? null : JSON.stringify(patch.signIn);
    if (patch.clientId !== undefined) set.client_id = patch.clientId;
    if (patch.clientSecretVariable !== undefined) set.client_secret_variable = patch.clientSecretVariable;
    if (patch.pendingHosts !== undefined) set.pending_hosts = JSON.stringify(patch.pendingHosts);
    if (patch.tools !== undefined) set.tools = JSON.stringify(patch.tools);
    if (patch.snapshot !== undefined) set.snapshot = patch.snapshot === null ? null : JSON.stringify(patch.snapshot);
    const rows = asRows(await db(TABLE).where({ id }).update(set).returning("*"));
    if (!rows[0]) throw new Error("This connector does not exist.");
    return fromRow(rows[0]);
  },

  /** Removes the row, every user's stored token for it, and its rows in every agent's `tools`. */
  async remove(db: Knex, id: string): Promise<void> {
    await db.transaction(async (trx: Knex.Transaction) => {
      await trx("user_credentials").where({ provider: providerKeyOf(id) }).del();
      const agents = asRows(await trx("agents").select("id", "tools"));
      for (const agent of agents) {
        const tools = parseJson<unknown>(agent.tools, null);
        if (!Array.isArray(tools)) continue;
        const kept = tools.filter((t: any) => !(t && t.type === CONNECTOR_TOOL_TYPE && t.id === id));
        if (kept.length !== tools.length) {
          await trx("agents").where({ id: agent.id }).update({ tools: JSON.stringify(kept) });
        }
      }
      await trx(TABLE).where({ id }).del();
    });
  },

  async markChanged(db: Knex, id: string, toolName: string, fingerprint: string): Promise<void> {
    await db.transaction(async (trx: Knex.Transaction) => {
      const row = await trx(TABLE).where({ id }).forUpdate().first();
      if (!row) return;
      const tools = parseJson<Connector["tools"]>(row.tools, {});
      const tool = tools[toolName];
      if (!tool) return;
      tools[toolName] = { ...tool, changed: { fingerprint, at: new Date().toISOString() } };
      await trx(TABLE).where({ id }).update({ tools: JSON.stringify(tools), updated_at: trx.fn.now() });
    });
  },
};
