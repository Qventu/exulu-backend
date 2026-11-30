import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Schema changes that `prisma db push` refuses to make on an existing LiteLLM
 * database, applied from LiteLLM's own migration files before the push.
 *
 * Exulu syncs LiteLLM's schema with `prisma db push` and never passes
 * `--accept-data-loss` (see db-init.ts). Prisma treats every new unique
 * constraint as possible data loss and stops, even on an empty table. When
 * that happens the push is skipped, the proxy starts on the old schema, chat
 * keeps working, and tag budgets and spend tracking fail with "column does not
 * exist" — measured on a copy of a production database, upgrading 1.97.0 to
 * 1.108.18.
 *
 * LiteLLM ships the equivalent change as an idempotent SQL migration in
 * `litellm_proxy_extras/migrations/`. Running that file first leaves nothing
 * for the push to object to. Each entry here is one such change, with the
 * condition that tells an un-migrated database from a migrated or a fresh one.
 */

/** The slice of `pg.Client` this module uses. */
export type PrePushClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
};

type PrePushMigration = {
  /** Directory name under litellm_proxy_extras/migrations. */
  name: string;
  /** True when the database has the old shape this migration replaces. */
  isNeeded: (client: PrePushClient) => Promise<boolean>;
};

const tableExists = async (client: PrePushClient, table: string): Promise<boolean> => {
  const res = await client.query(
    `SELECT 1 AS exists FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  return res.rows.length > 0;
};

const columnExists = async (
  client: PrePushClient,
  table: string,
  column: string,
): Promise<boolean> => {
  const res = await client.query(
    `SELECT 1 AS exists FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, column],
  );
  return res.rows.length > 0;
};

/**
 * LiteLLM 1.100 scoped JWT key mappings by issuer: the unique constraint on
 * (jwt_claim_name, jwt_claim_value) became (jwt_issuer, jwt_claim_name,
 * jwt_claim_value). The new column is NOT NULL DEFAULT '', so rows that were
 * unique under the old constraint stay unique under the new one and the
 * migration cannot fail on existing data.
 */
export const JWT_KEY_MAPPING_ISSUER_MIGRATION =
  "20260915000000_scope_jwt_key_mapping_by_issuer";

const MIGRATIONS: PrePushMigration[] = [
  {
    name: JWT_KEY_MAPPING_ISSUER_MIGRATION,
    isNeeded: async (client) =>
      // A fresh database has no table yet; the push creates it in its final
      // shape, and the migration's ALTER TABLE would fail on a missing table.
      (await tableExists(client, "LiteLLM_JWTKeyMapping")) &&
      !(await columnExists(client, "LiteLLM_JWTKeyMapping", "jwt_issuer")),
  },
];

export type PrePushResult = {
  applied: string[];
  failed: { name: string; error: string }[];
};

/**
 * Applies every pending pre-push migration, each in its own transaction.
 * Never throws: a failure is rolled back and reported, and the caller goes on
 * to the push, whose own error then names what is still in the way.
 */
export const applyPrePushMigrations = async (args: {
  client: PrePushClient;
  /** `<site-packages>/litellm_proxy_extras/migrations` of the installed LiteLLM. */
  migrationsDir: string;
  log: (line: string) => void;
}): Promise<PrePushResult> => {
  const { client, migrationsDir, log } = args;
  const result: PrePushResult = { applied: [], failed: [] };

  for (const migration of MIGRATIONS) {
    const file = resolve(migrationsDir, migration.name, "migration.sql");
    // Absent on a LiteLLM that predates the change: its schema.prisma still
    // has the old shape, so there is nothing to prepare.
    if (!existsSync(file)) continue;

    try {
      if (!(await migration.isNeeded(client))) continue;
    } catch (err) {
      result.failed.push({ name: migration.name, error: errorMessage(err) });
      continue;
    }

    const sql = readFileSync(file, "utf8");
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("COMMIT");
      result.applied.push(migration.name);
      log(`Applied LiteLLM migration ${migration.name} ahead of the schema push.`);
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The connection is gone; there is no transaction left to roll back.
      }
      result.failed.push({ name: migration.name, error: errorMessage(err) });
    }
  }

  return result;
};

const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);
