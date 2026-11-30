import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyPrePushMigrations,
  JWT_KEY_MAPPING_ISSUER_MIGRATION,
  type PrePushClient,
} from "./pre-push-migrations";

const MIGRATION_SQL = `ALTER TABLE "LiteLLM_JWTKeyMapping" ADD COLUMN IF NOT EXISTS "jwt_issuer" TEXT NOT NULL DEFAULT '';`;

/** A client that answers the two catalog probes and records everything else. */
const fakeClient = (state: { tableExists: boolean; columnExists: boolean; failOn?: string }) => {
  const statements: string[] = [];
  const client: PrePushClient = {
    query: async (sql: string, params?: unknown[]) => {
      statements.push(sql);
      if (state.failOn && sql.includes(state.failOn)) throw new Error("boom");
      if (sql.includes("information_schema.columns")) {
        return { rows: state.columnExists ? [{ exists: 1 }] : [] };
      }
      if (sql.includes("information_schema.tables")) {
        expect(params).toEqual(["LiteLLM_JWTKeyMapping"]);
        return { rows: state.tableExists ? [{ exists: 1 }] : [] };
      }
      return { rows: [] };
    },
  };
  return { client, statements };
};

describe("applyPrePushMigrations", () => {
  let dir: string;
  const lines: string[] = [];
  const log = (l: string) => void lines.push(l);

  const writeMigration = () => {
    const d = join(dir, JWT_KEY_MAPPING_ISSUER_MIGRATION);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "migration.sql"), MIGRATION_SQL);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "exulu-prepush-"));
    lines.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("applies the bundled migration in one transaction when the table predates jwt_issuer", async () => {
    writeMigration();
    const { client, statements } = fakeClient({ tableExists: true, columnExists: false });

    const result = await applyPrePushMigrations({ client, migrationsDir: dir, log });

    expect(result).toEqual({ applied: [JWT_KEY_MAPPING_ISSUER_MIGRATION], failed: [] });
    const writes = statements.filter((s) => !s.includes("information_schema"));
    expect(writes).toEqual(["BEGIN", MIGRATION_SQL, "COMMIT"]);
  });

  it("does nothing on a fresh database, where prisma db push creates the table itself", async () => {
    writeMigration();
    const { client, statements } = fakeClient({ tableExists: false, columnExists: false });

    const result = await applyPrePushMigrations({ client, migrationsDir: dir, log });

    expect(result).toEqual({ applied: [], failed: [] });
    expect(statements.some((s) => s === "BEGIN")).toBe(false);
  });

  it("does nothing when the column is already there", async () => {
    writeMigration();
    const { client, statements } = fakeClient({ tableExists: true, columnExists: true });

    const result = await applyPrePushMigrations({ client, migrationsDir: dir, log });

    expect(result).toEqual({ applied: [], failed: [] });
    expect(statements.some((s) => s === "BEGIN")).toBe(false);
  });

  it("does nothing when the installed LiteLLM does not ship the migration", async () => {
    // No file written: this is a LiteLLM older than the schema change.
    const { client, statements } = fakeClient({ tableExists: true, columnExists: false });

    const result = await applyPrePushMigrations({ client, migrationsDir: dir, log });

    expect(result).toEqual({ applied: [], failed: [] });
    expect(statements).toEqual([]);
  });

  it("rolls back and reports the failure instead of throwing", async () => {
    writeMigration();
    const { client, statements } = fakeClient({
      tableExists: true,
      columnExists: false,
      failOn: "ALTER TABLE",
    });

    const result = await applyPrePushMigrations({ client, migrationsDir: dir, log });

    expect(result.applied).toEqual([]);
    expect(result.failed).toEqual([{ name: JWT_KEY_MAPPING_ISSUER_MIGRATION, error: "boom" }]);
    expect(statements).toContain("ROLLBACK");
    expect(statements).not.toContain("COMMIT");
  });
});
