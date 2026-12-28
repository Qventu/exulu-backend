import { readFileSync } from "fs";
import { join } from "path";
import { getPostgresConnectionConfig } from "../src/postgres/client";
import { closingLine, parseArgs, runRunbook } from "./grant-inference";

const target = { host: "h", port: "5432", database: "d" };

type Call = { table: string; op: string; args: any[] };

function makeDb(opts: { roles: any[]; users?: any[]; hasColumn?: boolean }) {
  const calls: Call[] = [];
  const db: any = (table: string) => {
    const chain: any = {};
    for (const op of ["where", "whereIn", "select", "update", "delete", "del", "insert"]) {
      chain[op] = (...args: any[]) => {
        calls.push({ table, op, args });
        if (op === "select") {
          return Promise.resolve(table === "roles" ? opts.roles : (opts.users ?? []));
        }
        if (op === "update" || op === "delete" || op === "del" || op === "insert") {
          return Promise.resolve(1);
        }
        return chain;
      };
    }
    return chain;
  };
  db.schema = { hasColumn: async () => opts.hasColumn !== false };
  return { db, calls };
}

const writes = (calls: Call[]) => calls.filter((c) => ["update", "delete", "del", "insert"].includes(c.op));

const roles = [
  { id: "r1", name: "admin", inference: true },
  { id: "r2", name: "editor", inference: false },
  { id: "r3", name: "viewer", inference: null },
  { id: "r4", name: "external", inference: false },
];

describe("grant-inference runbook", () => {
  it("defaults to a dry run", () =>
    expect(parseArgs([])).toEqual({ apply: false, includeExternal: false }));

  it("parses the flags", () =>
    expect(parseArgs(["--apply", "--include-external"])).toEqual({
      apply: true,
      includeExternal: true,
    }));

  it("rejects unknown flags", () => expect(() => parseArgs(["--aply"])).toThrow(/Unknown argument/));

  it("dry run reports and writes nothing", async () => {
    const { db, calls } = makeDb({ roles });
    const report = await runRunbook(db, target, { apply: false, includeExternal: false });
    expect(report.applied).toBe(false);
    expect(report.rolesToGrant.map((r) => r.id)).toEqual(["r2", "r3"]);
    expect(report.rolesAlreadyGranted.map((r) => r.id)).toEqual(["r1"]);
    expect(calls.filter((c) => c.op === "update")).toHaveLength(0);
    expect(writes(calls)).toHaveLength(0);
  });

  it("apply grants inference to every role that lacks it, skipping external", async () => {
    const { db, calls } = makeDb({ roles });
    const report = await runRunbook(db, target, { apply: true, includeExternal: false });
    expect(report.applied).toBe(true);
    expect(report.rolesSkipped).toEqual([{ id: "r4", name: "external" }]);
    const updates = calls.filter((c) => c.op === "update");
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({ table: "roles", op: "update", args: [{ inference: true }] });
    const whereIn = calls.find((c) => c.table === "roles" && c.op === "whereIn")!;
    expect(whereIn.args).toEqual(["id", ["r2", "r3"]]);
  });

  it("--include-external grants external too", async () => {
    const { db, calls } = makeDb({ roles });
    const report = await runRunbook(db, target, { apply: true, includeExternal: true });
    expect(report.rolesSkipped).toEqual([]);
    expect(report.rolesToGrant.map((r) => r.id)).toEqual(["r2", "r3", "r4"]);
    expect(calls.find((c) => c.op === "whereIn")!.args[1]).toEqual(["r2", "r3", "r4"]);
  });

  it("lists Platform keys with no role or a dangling role, never Agents keys", async () => {
    const last = new Date("2026-12-01T00:00:00Z");
    const users = [
      { id: 1, firstname: "no-role", scope_mode: "admin", role: null, team: "t1", project: null, last_used: last },
      { id: 2, firstname: "null-scope", scope_mode: null, role: null, team: null, project: "p1", last_used: null },
      { id: 3, firstname: "dangling", scope_mode: "admin", role: "gone", team: null, project: null, last_used: null },
      { id: 4, firstname: "agents", scope_mode: "agents", role: null, team: null, project: null, last_used: null },
      { id: 5, firstname: "has-role", scope_mode: "admin", role: "r1", team: null, project: null, last_used: null },
    ];
    const { db } = makeDb({ roles, users });
    const report = await runRunbook(db, target, { apply: false, includeExternal: false });
    expect(report.keysWithoutRole).toEqual([
      { id: 1, name: "no-role", team: "t1", project: null, last_used: last },
      { id: 2, name: "null-scope", team: null, project: "p1", last_used: null },
      { id: 3, name: "dangling", team: null, project: null, last_used: null },
    ]);
  });

  it("never updates or deletes users", async () => {
    for (const options of [
      { apply: false, includeExternal: false },
      { apply: true, includeExternal: false },
      { apply: true, includeExternal: true },
    ]) {
      const { db, calls } = makeDb({ roles, users: [{ id: 1, firstname: "k", scope_mode: "admin", role: null }] });
      await runRunbook(db, target, options);
      expect(writes(calls).filter((c) => c.table === "users")).toHaveLength(0);
      expect(writes(calls).every((c) => c.table === "roles")).toBe(true);
    }
  });

  it("stops before writing when roles has no inference column", async () => {
    const { db, calls } = makeDb({ roles, hasColumn: false });
    await expect(runRunbook(db, target, { apply: true, includeExternal: false })).rejects.toThrow(
      "The roles table has no inference column. Upgrade the backend and run initdb first.",
    );
    expect(calls).toHaveLength(0);
  });

  it("a second apply changes nothing", async () => {
    const granted = roles.map((r) => ({ ...r, inference: true }));
    const { db, calls } = makeDb({ roles: granted });
    const report = await runRunbook(db, target, { apply: true, includeExternal: true });
    expect(report.rolesToGrant).toEqual([]);
    expect(report.applied).toBe(false);
    expect(calls.filter((c) => c.op === "update")).toHaveLength(0);
  });

  it("never goes through postgresClient and never creates databases or extensions", () => {
    const src = readFileSync(join(__dirname, "grant-inference.ts"), "utf8");
    expect(src).not.toMatch(/postgresClient\s*\(/);
    expect(src).not.toMatch(/CREATE\s+DATABASE/i);
    expect(src).not.toMatch(/CREATE\s+EXTENSION/i);
    expect(src).not.toMatch(/createExtension/);
  });

  it("derives the connection config from the env like the backend", () => {
    expect(
      getPostgresConnectionConfig({
        POSTGRES_DB_HOST: "db",
        POSTGRES_DB_PORT: "5433",
        POSTGRES_DB_USER: "u",
        POSTGRES_DB_PASSWORD: "p",
        POSTGRES_DB_NAME: "n",
        POSTGRES_DB_SSL: "true",
      } as any),
    ).toEqual({ host: "db", port: 5433, user: "u", database: "n", password: "p", ssl: { rejectUnauthorized: false } });
    const d = getPostgresConnectionConfig({} as any);
    expect(d).toMatchObject({ port: 5432, database: "exulu", ssl: false });
  });
});

describe("closingLine", () => {
  const role = { id: "r2", name: "editor" };
  it("says there is nothing to grant when no role needs it, dry run or apply", () => {
    expect(closingLine({ rolesToGrant: [] }, { apply: false, includeExternal: false })).toBe("Nothing to grant.");
    expect(closingLine({ rolesToGrant: [] }, { apply: true, includeExternal: false })).toBe("Nothing to grant.");
  });
  it("names the count otherwise", () => {
    expect(closingLine({ rolesToGrant: [role] }, { apply: false, includeExternal: false })).toBe(
      "Run again with --apply to grant Inference to 1 role(s).",
    );
    expect(closingLine({ rolesToGrant: [role] }, { apply: true, includeExternal: false })).toBe(
      "Granted Inference to 1 role(s).",
    );
  });
});
