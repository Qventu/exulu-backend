import type { Knex } from "knex";
import { postgresClient } from "./client";
import { coreSchemas, connectorsSchema, userCredentialsSchema } from "./core-schema";
import { mapType } from "@SRC/utils/map-types";
import { sanitizeName } from "@SRC/utils/sanitize-name";
import { addMissingFields, syncContextTables } from "./context-tables";
import { ensureFolderTree } from "./knowledge-folders";
import { ensureContextRegistry, loadManagedContexts, managedDefinition } from "@SRC/exulu/managed-contexts";
import { encryptString, generateApiKey } from "@SRC/auth/generate-key";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import type { ExuluContext } from "@SRC/exulu/context";
import { ensureEntityTables } from "@SRC/exulu/entities";
import { hydrateContextEmbedders } from "@SRC/exulu/hydrate-embedders";
import { initChatStateTables } from "@SRC/exulu/channels/state-tables";

const {
  agentsSchema,
  feedbackSchema,
  claimChecksSchema,
  testCasesSchema,
  evalSetsSchema,
  evalRunsSchema,
  agentSessionsSchema,
  platformConfigurationsSchema,
  agentMessagesSchema,
  modelsSchema,
  rolesSchema,
  teamsSchema,
  usersSchema,
  skillsSchema,
  statisticsSchema,
  variablesSchema,
  workflowTemplatesSchema,
  workflowTriggersSchema,
  agentChannelsSchema,
  channelLinksSchema,
  rbacSchema,
  projectsSchema,
  jobResultsSchema,
  promptLibrarySchema,
  contextPresetsSchema,
  contextFoldersSchema,
  contextProjectionsSchema,
  contextMapTopicsSchema,
  entityTypeSettingsSchema,
  promptFavoritesSchema,
  memoryUsagesSchema,
  memoryConflictsSchema,
  memoryJudgementsSchema,
  memoryConflictScansSchema,
  transcriptionJobsSchema,
  imageGenerationsSchema,
  sharedArtifactsSchema,
  otpSendAttemptsSchema,
} = coreSchemas.get();

/**
 * user_credentials.data held CryptoJS-AES ciphertext (an opaque base64
 * string) in a jsonb column — Postgres rejects it, so no credential was
 * ever stored (spec 2026-07-22-tool-credentials-chat-ui §1.1). Column
 * becomes text. Idempotent: gated on information_schema reporting jsonb
 * (knex.schema.hasColumn cannot check types). The table is empty in every
 * environment (the bug made writes impossible), so USING data::text is
 * trivially safe.
 */
export const migrateUserCredentialsDataColumn = async (knex: Knex): Promise<void> => {
  const dataType = await knex.raw(
    `SELECT data_type FROM information_schema.columns
      WHERE table_name = 'user_credentials' AND column_name = 'data'`,
  );
  if (dataType.rows?.[0]?.data_type === "jsonb") {
    console.log("[EXULU] Migrating user_credentials.data jsonb -> text.");
    await knex.raw(
      "ALTER TABLE user_credentials ALTER COLUMN data TYPE text USING data::text",
    );
  }
};

/*
 * There is deliberately no migration from the retired `workflow_triggers.address`
 * column to `secret`, and none removing the retired `email_inbound` platform
 * config. Removed 2026-10-05 (see init-exulu-db.destructive.test.ts).
 *
 * The delete was never needed: addMissingFields drops `required` and emits a
 * nullable column, and Postgres allows many nulls in a unique index, so `secret`
 * adds cleanly to a table that already has rows. Those rows then carry a null
 * secret, which the webhook lookup can never match — visibly inert, rather than
 * silently deleted. The stale `address` column and the orphan config row are
 * read by nothing and are left in place on purpose: leaving dead data costs a
 * column and a row, while guessing which deployments are disposable costs
 * somebody's configuration.
 */

// Do this before generic field sync. The column's absence is the migration
// marker: NULL is a deliberate "None" grant and must survive later init runs.
export async function migrateKnowledgePermission(db: Knex) {
  if (!(await db.schema.hasTable("roles")) || await db.schema.hasColumn("roles", "knowledge")) return;
  await db.transaction(async (trx) => {
    await trx.raw("LOCK TABLE roles IN ACCESS EXCLUSIVE MODE");
    if (await trx.schema.hasColumn("roles", "knowledge")) return;
    await trx.schema.alterTable("roles", (table) => table.text("knowledge"));
    await trx("roles")
      .whereIn("agents", ["read", "write"])
      .whereNot("name", "external")
      .update({ knowledge: trx.ref("agents") });
  });
}

/**
 * API keys can no longer be super admins. Demote any stored key that still
 * is one. Idempotent, runs on every initdb; returns the rows changed.
 */
export async function demoteApiKeys(db: Knex): Promise<number> {
  if (!(await db.schema.hasTable("users"))) return 0;
  return db("users").where({ type: "api", super_admin: true }).update({ super_admin: false });
}

const up = async function (knex: Knex) {
  console.log("[EXULU] Database up.");

  await ensureContextRegistry(knex);
  await migrateKnowledgePermission(knex);
  const schemas = [
    agentSessionsSchema(),
    agentMessagesSchema(),
    modelsSchema(),
    rolesSchema(),
    teamsSchema(),
    testCasesSchema(),
    evalSetsSchema(),
    evalRunsSchema(),
    platformConfigurationsSchema(),
    statisticsSchema(),
    projectsSchema(),
    jobResultsSchema(),
    promptLibrarySchema(),
    contextPresetsSchema(),
    contextFoldersSchema(),
    contextProjectionsSchema(),
    contextMapTopicsSchema(),
    entityTypeSettingsSchema(),
    promptFavoritesSchema(),
    memoryUsagesSchema(),
    memoryConflictsSchema(),
    memoryJudgementsSchema(),
    memoryConflictScansSchema(),
    transcriptionJobsSchema(),
    imageGenerationsSchema(),
    sharedArtifactsSchema(),
    rbacSchema(),
    agentsSchema(),
    feedbackSchema(),
    claimChecksSchema(),
    variablesSchema(),
    skillsSchema(),
    workflowTemplatesSchema(),
    workflowTriggersSchema(),
    // Only present when the "channels" entitlement is licensed.
    ...(agentChannelsSchema && channelLinksSchema
      ? [agentChannelsSchema(), channelLinksSchema()]
      : []),
    otpSendAttemptsSchema(),
  ];

  const createTable = async (schema: ExuluTableDefinition) => {
    if (!(await knex.schema.hasTable(schema.name.plural))) {
      console.log(`[EXULU] Creating ${schema.name.plural} table.`);
      await knex.schema.createTable(schema.name.plural, (table) => {
        table.uuid("id").primary().defaultTo(knex.fn.uuid());
        table.timestamp("createdAt").defaultTo(knex.fn.now());
        table.timestamp("updatedAt").defaultTo(knex.fn.now());

        for (const field of schema.fields) {
          const { type, name, default: defaultValue, unique } = field;
          if (!type || !name) {
            continue;
          }
          mapType(table, type, sanitizeName(name), defaultValue, unique);
        }
      });
    } else {
      console.log(`[EXULU] Checking missing fields to ${schema.name.plural} table.`);
      await addMissingFields(knex, schema.name.plural, schema.fields);
    }
  };
  for (const schema of schemas) {
    console.log(`[EXULU] Creating ${schema.name.plural} table.`, schema.fields);
    await createTable(schema);
  }
  await ensureFolderTree(knex);

  // Journey reads an earliest day and disjoint UTC week ranges. Keep the
  // mutable total out of the index and allow writes during the first build.
  if (await knex.schema.hasTable("tracking")) {
    await knex.raw(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS tracking_journey_created_idx
          ON tracking (name, "createdAt")
          WHERE type = 'AGENT_RUN'
            AND name IN ('count', 'imp_chat_day_v1', 'optimization_input_tokens')`,
    );
  }

  // The user_credentials table replaces the earlier oauth_tokens one. The drop
  // that used to stand here was removed 2026-10-05: nothing in this package
  // reads oauth_tokens any more, so an installation that still has it carries a
  // dead table, which is cheaper to leave than a CASCADE is to get wrong — it
  // would take whatever depends on the table with it.
  await knex.raw(userCredentialsSchema());
  await migrateUserCredentialsDataColumn(knex);
  await knex.raw(connectorsSchema());

  // Email-trigger dedup (spec §4.4.5): Message-ID lookups per routine are
  // DB-backed so webhook retries, intake-job retries, and Redis restarts can
  // never double-fire a run. Gated on the columns existing so boot order
  // relative to the runs-engine migration (Plan 1) is safe; the index is
  // created on the first boot after both are present.
  if (
    (await knex.schema.hasColumn("job_results", "workflow")) &&
    (await knex.schema.hasColumn("job_results", "trigger_metadata"))
  ) {
    await knex.raw(
      "CREATE INDEX IF NOT EXISTS job_results_email_dedup_idx ON job_results (workflow, (trigger_metadata->>'message_id'))",
    );
  }

  // Next auth tables
  if (!(await knex.schema.hasTable("verification_token"))) {
    console.log("[EXULU] Creating verification_token table.");
    await knex.schema.createTable("verification_token", (table) => {
      table.text("identifier").notNullable();
      table.timestamp("expires", { useTz: true }).notNullable();
      table.text("token").notNullable();
      table.primary(["identifier", "token"]);
    });
  }

  if (!(await knex.schema.hasTable("users"))) {
    console.log("[EXULU] Creating users table.");
    await knex.schema.createTable("users", (table) => {
      table.increments("id").primary(); // next auth stores users with id type SERIAL, so we need to use number
      table.timestamp("createdAt").defaultTo(knex.fn.now());
      table.timestamp("updatedAt").defaultTo(knex.fn.now());
      table.string("name", 255);
      table.string("password", 255);
      table.string("email", 255);
      table.timestamp("emailVerified", { useTz: true });
      table.text("image");
      for (const field of usersSchema().fields) {
        console.log("[EXULU] field", field);
        const { type, name, default: defaultValue, unique } = field;
        if (
          name === "id" ||
          name === "name" ||
          name === "email" ||
          name === "emailVerified" ||
          name === "image" ||
          name === "password"
        ) {
          continue;
        }

        if (!type || !name) {
          continue;
        }
        mapType(table, type, sanitizeName(name), defaultValue, unique);
      }
    });
  } else {
    await addMissingFields(knex, "users", usersSchema().fields, [
      "id",
      "name",
      "email",
      "emailVerified",
      "image",
    ]);
  }

  const demoted = await demoteApiKeys(knex);
  if (demoted) console.log(`[EXULU] Demoted ${demoted} super-admin API key(s).`);

  // Private user preferences, deliberately outside generic GraphQL CRUD.
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS chat_pins (
      user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id uuid NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      pinned_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, session_id)
    );
    CREATE INDEX IF NOT EXISTS chat_pins_session_idx ON chat_pins (session_id);
  `);

  if (!(await knex.schema.hasTable("accounts"))) {
    console.log("[EXULU] Creating accounts table.");
    await knex.schema.createTable("accounts", (table) => {
      table.increments("id").primary(); // next auth stores users with id type SERIAL, so we need to use number
      table.integer("userId").notNullable();
      table.string("type", 255).notNullable();
      table.string("provider", 255).notNullable();
      table.string("providerAccountId", 255).notNullable();
      table.text("refresh_token");
      table.text("access_token");
      table.bigInteger("expires_at");
      table.text("id_token");
      table.text("scope");
      table.text("session_state");
      table.text("token_type");
    });
  }

  // Add the post_processing column to the existing transcriptions context
  // items table. Context tables are only created-if-absent (no add-missing
  // for existing context tables), so this targeted, idempotent migration backs
  // the Recall meeting-bot post-processing feature on already-provisioned DBs.
  // New installs get the column from the context field definition directly.
  // Design doc: docs/superpowers/specs/2026-06-19-recall-meeting-recording-design.md
  if (await knex.schema.hasTable("transcriptions_items")) {
    const hasPostProcessing = await knex.schema.hasColumn(
      "transcriptions_items",
      "post_processing",
    );
    if (!hasPostProcessing) {
      console.log(
        "[EXULU] Adding 'post_processing' column to transcriptions_items.",
      );
      await knex.schema.alterTable("transcriptions_items", (table) => {
        table.jsonb("post_processing");
      });
    }
  }

  // Review/publish split (spec 2026-10-06): rows already in the knowledge
  // base were reviewed at the moment they were saved. Stamp them so the UI
  // does not show every historical transcript as "needs review".
  // Idempotent: the WHERE clause matches zero rows on every boot after the
  // first.
  if (await knex.schema.hasColumn("transcription_jobs", "reviewed_at")) {
    const stamped = await knex("transcription_jobs")
      .whereNotNull("saved_item_id")
      .whereNull("reviewed_at")
      .update({ reviewed_at: knex.ref("updatedAt") });
    if (stamped) {
      console.log(`[EXULU] Stamped reviewed_at on ${stamped} already-published transcripts.`);
    }
  }

  // Email-triggered routines (spec 2026-07-15 §3.3): job_results gets an
  // explicit `workflow` column (added above by addMissingFields from
  // jobResultsSchema). One-time backfill parses the legacy label format
  // 'workflow-run-<workflow_template_id>' ('workflow-run-' = 13 chars) and
  // stamps type='workflow' so the runs API's type filter matches old rows.
  // Idempotent: the WHERE clause matches zero rows on every boot after the
  // first. `trigger` deliberately stays NULL for old rows (spec: don't guess).
  if (await knex.schema.hasColumn("job_results", "workflow")) {
    const backfilled = await knex.raw(
      `UPDATE job_results
          SET workflow = SUBSTRING(label FROM 14),
              type = COALESCE(type, 'workflow')
        WHERE label LIKE 'workflow-run-%'
          AND workflow IS NULL`,
    );
    if (backfilled?.rowCount) {
      console.log(
        `[EXULU] Backfilled job_results.workflow on ${backfilled.rowCount} rows from labels.`,
      );
    }
    // Runs views query by (workflow, state, trigger) ordered by createdAt.
    await knex.raw(
      `CREATE INDEX IF NOT EXISTS job_results_workflow_state_trigger_created_idx
          ON job_results (workflow, state, trigger, "createdAt")`,
    );
    // The runs list splits a routine's runs into open/done by work status.
    // addMissingFields adds columns without their indexes, so existing
    // deployments get this one here.
    await knex.raw(
      `CREATE INDEX IF NOT EXISTS job_results_workflow_work_status_created_idx
          ON job_results (workflow, work_status, "createdAt")`,
    );
    // resumeRoutineRunIfWaiting queries by session on every chat turn;
    // the partial index keeps the common no-waiting-run case an index-only miss.
    await knex.raw(
      `CREATE INDEX IF NOT EXISTS job_results_session_waiting_idx
          ON job_results (session) WHERE state = 'waiting_approval'`,
    );
  }

  // Memory usage (sub-project 3a): idempotent writes + the aggregate paths.
  if (await knex.schema.hasTable("memory_usages")) {
    await knex.raw(
      `CREATE UNIQUE INDEX IF NOT EXISTS memory_usages_message_memory_uidx
          ON memory_usages (message_id, memory_id)`,
    );
    await knex.raw(
      `CREATE INDEX IF NOT EXISTS memory_usages_context_memory_created_idx
          ON memory_usages (context, memory_id, "createdAt")`,
    );
    await knex.raw(
      `CREATE INDEX IF NOT EXISTS memory_usages_context_created_idx
          ON memory_usages (context, "createdAt")`,
    );
  }

  // Memory conflicts (sub-project 3b): upsert idempotence via key, query by context+status.
  if (await knex.schema.hasTable("memory_conflicts")) {
    await knex.raw(`CREATE INDEX IF NOT EXISTS memory_conflicts_context_status_idx ON memory_conflicts (context, status)`);
  }

  // Claim check persistence (Task B3): row uniqueness is (session, message_id,
  // user), not (session, message_id) alone — read-scoping is by (session,
  // user), and a unique index on (session, message_id) alone would let two
  // different users racing the same session uuid and message id collide on
  // one row. This index is what lets saveClaimCheck's onConflict(...).merge()
  // upsert (src/exulu/claim-check/store.ts) work as a true upsert instead of
  // a delete-then-insert: a row belonging to a different user can never
  // conflict with, and therefore is never touched by, another user's write.
  if (await knex.schema.hasTable("claim_checks")) {
    await knex.raw(
      `CREATE UNIQUE INDEX IF NOT EXISTS claim_checks_session_message_user_uidx
          ON claim_checks (session, message_id, "user")`,
    );
  }

  // Channels: one channel per (agent, type) and one link per (channel, identity).
  // The link upsert and the inbound lookup rely on these being unique.
  if (await knex.schema.hasTable("agent_channels")) {
    await knex.raw(
      `CREATE UNIQUE INDEX IF NOT EXISTS agent_channels_agent_type_uidx
          ON agent_channels (agent, type)`,
    );
  }
  if (await knex.schema.hasTable("channel_links")) {
    await knex.raw(
      `CREATE UNIQUE INDEX IF NOT EXISTS channel_links_channel_identity_uidx
          ON channel_links (channel, identity)`,
    );
    // The chat SDK's own tables (subscriptions, locks, cache, ...), created by
    // the adapter so a later SDK version brings its own schema. Never throws:
    // a failure is logged and boot continues.
    await initChatStateTables();
  }

  /*  if (!await knex.schema.hasTable('sessions')) {
         await knex.schema.createTable('sessions', table => {
             table.increments('id').primary();
             table.integer('userId').notNullable();
             table.timestamp('expires', { useTz: true }).notNullable();
             table.string('sessionToken', 255).notNullable();
         });
     } */
};

export const execute = async ({ contexts }: { contexts: ExuluContext[] }) => {
  const { db } = await postgresClient();
  console.log("[EXULU] Checking Exulu IMP database status.");
  await up(db);
  // init-db scripts run in their own process. Re-read the registry even if
  // the caller handed us an app snapshot, then reconcile both sources.
  const code = contexts.filter((context) => !managedDefinition(context));
  const all = [...code, ...await loadManagedContexts(db, code)];
  await hydrateContextEmbedders(all);
  for (const context of all) {
    await syncContextTables(db, context, !!managedDefinition(context));
    await ensureEntityTables(context);
  }
  // One-time backfill of the Transcripts home list columns (spec
  // 2026-09-29 §2.1). addMissingFields has just added the columns as NULL;
  // it cannot populate them from another table. Idempotent: matches zero
  // rows on every boot after the first.
  if (
    (await db.schema.hasTable("transcriptions_items")) &&
    (await db.schema.hasColumn("transcriptions_items", "recording_source"))
  ) {
    const backfilled = await db.raw(
      `UPDATE transcriptions_items AS i
          SET recording_source = COALESCE(j.source, 'whisper'),
              job_id           = j.id,
              recorded_at      = COALESCE(j.join_at, j."createdAt"),
              project_id       = j.project_id
         FROM transcription_jobs AS j
        WHERE j.saved_item_id = i.id
          AND i.recording_source IS NULL`,
    );
    if (backfilled?.rowCount) {
      console.log(
        `[EXULU] Backfilled transcripts list columns on ${backfilled.rowCount} rows.`,
      );
    }
  }
  console.log("[EXULU] Inserting default user and admin role.");
  const existingAdminRole = await db.from("roles").where({ name: "admin" }).first();
  const existingDefaultRole = await db.from("roles").where({ name: "default" }).first();
  let adminRoleId;

  if (!existingAdminRole) {
    console.log("[EXULU] Creating admin role.");
    const role = await db
      .from("roles")
      .insert({
        name: "admin",
        agents: "write",
        knowledge: "write",
        api: "write",
        workflows: "write",
        variables: "write",
        users: "write",
        evals: "write",
        budget_management: "write",
        inference: true,
      })
      .returning("id");
    adminRoleId = role[0].id;
  } else {
    adminRoleId = existingAdminRole.id;
  }

  if (!existingDefaultRole) {
    console.log("[EXULU] Creating default role.");
    await db
      .from("roles")
      .insert({
        name: "default",
        agents: "write",
        knowledge: "write",
        api: "read",
        workflows: "read",
        variables: "read",
        users: "read",
        evals: "read",
      })
      .returning("id");
  }

  const existingExternalRole = await db
    .from("roles")
    .where({ name: "external" })
    .first();
  if (!existingExternalRole) {
    console.log("[EXULU] Creating external role.");
    // All permission areas null: external (self-registered) users can chat
    // with guest-enabled agents but hold no platform rights.
    await db.from("roles").insert({ name: "external" }).returning("id");
  }

  const existingUser = await db.from("users").where({ email: "admin@exulu.com" }).first();
  // A person (type "user"), created at init time only.
  if (!existingUser) {
    const password = await encryptString("admin");
    console.log("[EXULU] Creating default admin user.");
    await db.from("users").insert({
      name: "exulu",
      email: "admin@exulu.com",
      super_admin: true,
      createdAt: new Date(),
      emailVerified: new Date(),
      updatedAt: new Date(),
      password: password,
      type: "user",
      role: adminRoleId,
    });
  }

  const { key } = await generateApiKey("exulu", "api@exulu.com");
  console.log("[EXULU] Database initialized.");
  console.log("[EXULU] Default api key: ", `${key}`);
  console.log("[EXULU] Default password if using password auth: ", `admin`);
  console.log("[EXULU] Default email if using password auth: ", `admin@exulu.com`);
  return;
};
