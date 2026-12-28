import Knex from "knex";
import type { Knex as KnexType } from "knex";
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import pgvector from "pgvector/knex"; // Side-effect import: registers pgvector methods with knex
let db: Record<string, KnexType | undefined> = {};
let databaseExistsChecked = false;

// Resolved lazily: at module scope this file can be evaluated (via a shared
// bundle chunk) before dotenv has populated process.env.
const getDbName = () => process.env.POSTGRES_DB_NAME || "exulu";

/**
 * The plain connection settings every backend connection shares. Pure: reads
 * the given env and connects to nothing, so tooling can show or reuse them.
 */
export function getPostgresConnectionConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    host: env.POSTGRES_DB_HOST,
    port: parseInt(env.POSTGRES_DB_PORT || "5432"),
    user: env.POSTGRES_DB_USER,
    database: env.POSTGRES_DB_NAME || "exulu",
    password: env.POSTGRES_DB_PASSWORD,
    ssl: env.POSTGRES_DB_SSL === "true" ? { rejectUnauthorized: false } : false,
  };
}

async function ensureDatabaseExists(): Promise<void> {
  const dbName = getDbName();
  // Connect to default postgres database to check/create exulu database
  const defaultKnex = Knex({
    client: "pg",
    connection: {
      ...getPostgresConnectionConfig(),
      database: "postgres", // Connect to default database
      connectionTimeoutMillis: 10000,
    },
    pool: {
      min: 2,
      max: 4,
      acquireTimeoutMillis: 30000,
      createTimeoutMillis: 30000,
      idleTimeoutMillis: 30000,
      reapIntervalMillis: 1000,
      createRetryIntervalMillis: 200,
    },
  });

  try {
    // Check if exulu database exists
    const result = await defaultKnex.raw(`
            SELECT 1 FROM pg_database WHERE datname = '${dbName}'
        `);

    if (result.rows.length === 0) {
      console.log(`[EXULU] Database '${dbName}' does not exist. Creating it...`);
      await defaultKnex.raw(`CREATE DATABASE ${dbName}`);
      console.log(`[EXULU] Database '${dbName}' created successfully.`);
    } else {
      console.log(`[EXULU] Database '${dbName}' already exists.`);
    }
  } catch (error) {
    console.error(
      "[EXULU] Error while checking to ensure the database exists, this could be if the user running the server does not have database admin rights, it is fine to ignore this if you are sure the database exists.",
      error,
    );
    return;
  } finally {
    await defaultKnex.destroy();
  }
}

export async function postgresClient(): Promise<{
  db: KnexType;
}> {
  if (!db["exulu"]) {
    try {
      // Only check database existence once per application lifecycle
      if (!databaseExistsChecked) {
        await ensureDatabaseExists();
        databaseExistsChecked = true;
      }
      const knex = Knex({
        client: "pg",
        connection: {
          ...getPostgresConnectionConfig(),
          // TCP keepalive prevents idle sockets from being silently dropped by
          // intermediate network devices (NAT, firewalls) between us and Hetzner.
          keepAlive: true,
          keepAliveInitialDelayMillis: 10000,
          connectionTimeoutMillis: 30000,
          statement_timeout: 1800000,
          query_timeout: 1800000,
        },
        pool: {
          min: 10,
          max: 300,
          acquireTimeoutMillis: 120000,
          createTimeoutMillis: 30000,
          idleTimeoutMillis: 30000,
          reapIntervalMillis: 1000,
          createRetryIntervalMillis: 200,
          // Enable propagateCreateError to properly handle connection creation failures
          propagateCreateError: false,
          // Log pool events to help debug connection issues
          afterCreate: (conn: any, done: any) => {
            console.log("[EXULU] New database connection created");
            conn.query("SET statement_timeout = 1800000; SET hnsw.ef_search = 20", (err: any) => {
              if (err) {
                console.error("[EXULU] Error setting connection parameters:", err);
              }
              done(err, conn);
            });
          },
        },
      });
      try {
        // Unfortunately, knex does not include createExtensionIfNotExists in
        // its type definitions, so we need to cast it to any.
        await (knex.schema as any).createExtensionIfNotExists("vector");
      } catch (error) {
        console.error(
          "[EXULU] Error creating vector extension, this might be fine if you already activated the extension and the 'user' running this script does not have higher level database permissions.",
          error,
        );
      }
      db["exulu"] = knex;
    } catch (error) {
      console.error("[EXULU] Error initializing exulu database.", error);
      throw error;
    }
  }

  return {
    db: db["exulu"],
  };
}
