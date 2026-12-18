/**
 * A small in-memory stand-in for the knex calls the connector code makes: enough for the connectors store, the
 * approved-hosts row, variables and user_credentials. Rows are plain objects; every read hands out a copy.
 * Not a query engine: equality filters, whereIn, first, insert (with onConflict ignore/merge), update
 * (with returning), del, and a transaction that runs on the same data.
 */
import { randomUUID } from "node:crypto";

type Row = Record<string, any>;

const DEFAULTS: Record<string, () => Row> = {
  connectors: () => ({
    id: randomUUID(),
    description: "",
    sign_in: null,
    client_id: null,
    client_secret_variable: null,
    pending_hosts: "[]",
    tools: "{}",
    snapshot: null,
    created_at: new Date(),
    updated_at: new Date(),
  }),
};

class Query {
  private filters: Array<(r: Row) => boolean> = [];
  private op: "select" | "insert" | "update" | "del" = "select";
  private payload: Row = {};
  private conflict: { cols: string[]; mode: "ignore" | "merge"; merge?: Row } | null = null;
  private wantsRows = false;

  constructor(
    private readonly tables: Record<string, Row[]>,
    private readonly table: string,
  ) {
    this.tables[table] ??= [];
  }

  private get rows(): Row[] {
    return this.tables[this.table] as Row[];
  }

  where(cond: Row): this {
    this.filters.push((r) => Object.entries(cond).every(([k, v]) => String(r[k]) === String(v)));
    return this;
  }
  whereIn(col: string, values: unknown[]): this {
    this.filters.push((r) => values.map(String).includes(String(r[col])));
    return this;
  }
  select(..._cols: string[]): this {
    return this;
  }
  orderBy(..._args: unknown[]): this {
    return this;
  }
  forUpdate(): this {
    return this;
  }
  returning(_cols?: string): this {
    this.wantsRows = true;
    return this;
  }
  insert(row: Row): this {
    this.op = "insert";
    this.payload = row;
    return this;
  }
  onConflict(cols: string | string[]) {
    const list = Array.isArray(cols) ? cols : [cols];
    return {
      ignore: (): Query => {
        this.conflict = { cols: list, mode: "ignore" };
        return this;
      },
      merge: (obj: Row): Query => {
        this.conflict = { cols: list, mode: "merge", merge: obj };
        return this;
      },
    };
  }
  update(set: Row): this {
    this.op = "update";
    this.payload = set;
    return this;
  }
  del(): this {
    this.op = "del";
    return this;
  }
  async first(): Promise<Row | undefined> {
    const rows = this.matching();
    return rows[0] ? structuredClone(rows[0]) : undefined;
  }

  private matching(): Row[] {
    return this.rows.filter((r) => this.filters.every((f) => f(r)));
  }

  private run(): unknown {
    const rows = this.rows;
    if (this.op === "select") return this.matching().map((r) => structuredClone(r));
    if (this.op === "insert") {
      const existing = this.conflict
        ? rows.find((r) => this.conflict!.cols.every((c) => String(r[c]) === String(this.payload[c])))
        : undefined;
      if (existing) {
        if (this.conflict!.mode === "merge") Object.assign(existing, this.conflict!.merge);
        return this.wantsRows ? [structuredClone(existing)] : 1;
      }
      const row = { ...(DEFAULTS[this.table]?.() ?? {}), ...this.payload };
      rows.push(row);
      return this.wantsRows ? [structuredClone(row)] : 1;
    }
    if (this.op === "update") {
      const hit = this.matching();
      for (const r of hit) Object.assign(r, this.payload);
      return this.wantsRows ? hit.map((r) => structuredClone(r)) : hit.length;
    }
    const hit = this.matching();
    this.tables[this.table] = rows.filter((r) => !hit.includes(r));
    return hit.length;
  }

  then<T>(resolve: (value: unknown) => T, reject?: (reason: unknown) => T): Promise<T> {
    try {
      return Promise.resolve(this.run()).then(resolve, reject);
    } catch (e) {
      return Promise.reject(e).then(resolve, reject);
    }
  }
}

export type FakeDb = ((table: string) => Query) & {
  from: (table: string) => Query;
  fn: { now: () => Date };
  transaction: <T>(work: (trx: FakeDb) => Promise<T>) => Promise<T>;
  tables: Record<string, Row[]>;
};

export const createFakeDb = (): FakeDb => {
  const tables: Record<string, Row[]> = {};
  const db = ((table: string) => new Query(tables, table)) as FakeDb;
  db.from = (table) => new Query(tables, table);
  db.fn = { now: () => new Date() };
  db.transaction = async (work) => work(db);
  db.tables = tables;
  return db;
};
