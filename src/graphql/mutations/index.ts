import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import { isProtectedConfigKey, SERVER_OWNED_FIELDS } from "@SRC/exulu/protected-config-keys";
import { canWriteVariables } from "@SRC/exulu/variable-rights";
import type { ExuluContext } from "@SRC/exulu/context";
import { getChunksTableName, getTableName } from "@SRC/exulu/context";
import { deleteChunks } from "@SRC/exulu/chunk-writes";
import { exuluApp } from "@SRC/exulu/app/singleton";
import { prepareItemWrite } from "@SRC/exulu/item-write";
import { assertItemFileKeysReadable } from "@SRC/exulu/item-file-keys";
import { resolveEntityModel, setEntityModelSetting } from "@SRC/exulu/entities";
import { updateStatistic } from "@SRC/exulu/statistics";
import type { ExuluTool } from "@SRC/exulu/tool";
import type { ExuluConfig } from "@SRC/exulu/app";
import { contextItemsProcessorHandler } from "../resolvers/utils";
import { auditSearchPolicy } from "@SRC/templates/tools/web-search-policy";
import { applyAccessControl } from "../utilities/access-control";
import { getRequestedFields } from "../resolvers/utils";
import { SALT_ROUNDS } from "@SRC/auth/generate-key.ts";
import { postgresClient } from "@SRC/postgres/client";
import { applyFilters } from "../resolvers/apply-filters.ts";
import { validateCreateOrRemoveSuperAdminPermission } from "../utilities/validate-super-admin-update.ts";
import { encryptSensitiveFields } from "../utilities/encrypt-sensitive-fields.ts";
import bcrypt from "bcryptjs";
import { finalizeRequestedFields } from "../utilities/sanitize-and-hydrate-fields.ts";
import { STATISTICS_TYPE_ENUM, type STATISTICS_TYPE } from "@EXULU_TYPES/enums/statistics.ts";
import { deleteAgentSessionData } from "@SRC/exulu/routines/run-state.ts";
import { queues as ExuluQueues } from "@EE/queues/queues";
import { registerImportQueue } from "@EE/queues/import-queue";
import { startImport, cancelImport, StartImportError } from "@SRC/exulu/import/start-import";
import { itemsPaginationRequest, sanitizeRequestedFields } from "../resolvers/index.ts";
import { handleRBACUpdate } from "../../../ee/rbac-update.ts";
import { applyAgentGuestFieldTransforms } from "../utilities/agent-guest-fields";
import { afterAgentDelete, afterAgentWrite } from "@SRC/exulu/channels/api";
import { afterUserDeleteBestEffort } from "@SRC/exulu/channels/lifecycle";
import { shouldGenerateEmbeddings } from "./should-generate-embeddings";
import { changeContextEmbedder } from "@SRC/exulu/embedder-change";
import { dropProjection } from "@SRC/exulu/projection/store";
import {
  clearEmbedderSetting,
  setEmbedderSetting,
} from "@SRC/exulu/embedder-settings";
import {
  captureCodeEmbedder,
  codeEmbedderFor,
  hydrateContextEmbedders,
  contextEmbedderInfoFor,
  willEmbedOnQueue,
} from "@SRC/exulu/hydrate-embedders";
import { currentChunksDimensionality } from "@SRC/exulu/chunks-dimensionality";
import { getEmbeddingModelInfo } from "@SRC/exulu/litellm/parse-embedding-models";
import {
  resolveTranscriptsSettings,
  saveTranscriptsSettings,
  filterLivePresets,
} from "@SRC/exulu/transcripts-settings";
import { parseSettingsInput } from "./transcripts-settings-input";
import { parseSessionOptimizationInput } from "./session-optimization-input";
import {
  buildSessionOptimizationInfo,
  saveInstanceSetting,
} from "@EE/session-optimization/settings";
import { sessionOptimizationLicensed } from "@EE/session-optimization/licence";
import { sidekickSessionWriteRefusal } from "@EE/sidekick/gates";
import { markSessionSeenForViewer } from "./mark-session-seen";
import { setChatPinned } from "../chat-pins";
import { assertPlatformKeyGrants, newApiKeyCredentials } from "./create-api-key";
import { canWritePublicSkill } from "@SRC/skills/skill-access";
import { hasCompanionWriteGrant } from "@SRC/exulu/companion/write-grant";
import { isOwnUserSelfServiceWrite } from "../utilities/user-self-service";
import {
  assertApiKeyRemovable,
  assertNoSuperAdminKey,
  assertPlatformKeyHasRole,
  prepareApiKeyCreate,
  prepareApiKeyUpdate,
  type IssuerDeps,
} from "../utilities/api-key-issuer-rules";

// Same allow-list as utils/check-item-write-access.ts — the modes a client
// may explicitly set on create.
const VALID_RIGHTS_MODES = ["private", "users", "roles", "teams", "public"];

const postprocessDeletion = async ({
  table,
  requestedFields,
  contexts,
  tools,
  result,
}: {
  table: ExuluTableDefinition;
  requestedFields: string[];
  contexts: ExuluContext[];
  tools: ExuluTool[];
  result: any;
}) => {
  if (!result) {
    return result;
  }
  if (Array.isArray(result)) {
    result = result.map((item) => {
      return postprocessDeletion({
        table,
        requestedFields,
        contexts,
        tools,
        result: item,
      });
    });
  } else {
    // Item mutations already remove referencing chunks before deleting the item.
    if (table.type === "agent_sessions") {
      if (!result.id) {
        return result;
      }
      const { db } = await postgresClient();
      await deleteAgentSessionData(db, result.id, ExuluQueues);
    }
    if (table.type === "eval_runs") {
      if (!result.id) {
        return result;
      }
      const { db } = await postgresClient();
      // Find any entries in job_results
      // that contain the eval run id as
      // part of the label.
      await db
        .from("job_results")
        .where({ label: { contains: result.id } })
        .del();
      await db.from("eval_runs").where({ id: result.id }).del();
    }
  }
  return result;
};

const postprocessUpdate = async ({
  table,
  requestedFields,
  contexts,
  tools,
  result,
  user,
  role,
  config,
  operation,
  archiveChanged,
  generateEmbeddings,
}: {
  table: ExuluTableDefinition;
  requestedFields: string[];
  contexts: ExuluContext[];
  tools: ExuluTool[];
  result: any;
  user: number;
  role: string;
  config: ExuluConfig;
  operation: "create" | "update";
  archiveChanged?: boolean;
  generateEmbeddings?: boolean;
}): Promise<{
  result: any;
  job?: string;
}> => {
  if (!result) {
    return result;
  }
  if (Array.isArray(result)) {
    result = result.map((item) => {
      return postprocessDeletion({
        table,
        requestedFields,
        contexts,
        tools,
        result: item,
      });
    });
  } else {
    if (table.type === "items") {
      if (!result.id) {
        return result;
      }
      const context = contexts.find((context) => context.id === table.id);
      if (!context) {
        throw new Error("Context " + table.id + " not found in registry.");
      }
      if (!context.embedder) {
        return result;
      }

      // Archiving changes the eligible vectors even when embedding is off.
      if (archiveChanged) await exuluApp.chunksChanged(context.id);

      // Embedding and processor blocks are mutually exclusive: the embedding block
      // returns early on success, so a context configured with both an embedder
      // trigger and a processor trigger will run only the embedder.
      // This expanded in scope when creates on onInsert contexts began embedding.
      if (
        shouldGenerateEmbeddings({
          calculateVectors: context.configuration.calculateVectors,
          operation,
          override: generateEmbeddings,
        })
      ) {
        const { db } = await postgresClient();
        console.log("[EXULU] Deleting chunks for item", result.id);

        const exists = await context.chunksTableExists();
        // delete chunks first
        if (exists) {
          await deleteChunks(db, context.id, { source: result.id });
          console.log("[EXULU] Deleted chunks for item", result.id);
        }

        console.log("[EXULU] Embedder", context.embedder);
        console.log("[EXULU] Configuration", context.configuration);
        console.log("[EXULU] Generating embeddings for item", result.id);

        const { job } = await context.embeddings.generate.one({
          item: result,
          user: user,
          role: role,
          trigger: "api",
          config: config,
        });
        return {
          result: result,
          job,
        };
      }

      if (
        context.processor &&
        (context.processor.config?.trigger === "onUpdate" ||
          context.processor.config?.trigger === "always")
      ) {
        const { jobs } = await contextItemsProcessorHandler(context, config, [result], user, role);
        return {
          result: result,
          job: jobs[0],
        };
      }

      return result;
    }
  }
  return result;
};

/**
 * Build the TranscriptsSettingsInfo payload shared by the `transcriptsSettings`
 * query (src/graphql/schemas/index.ts) and the `setTranscriptsSettings`
 * mutation below, so a save and the page's own refetch are built identically.
 *
 * summaryPresets is filtered through filterLivePresets before being returned:
 * prompts/agents are deleted independently of this page, so a stale preset
 * (pointing at a prompt_library row or agent that no longer exists) is
 * expected, not exceptional — it is reported separately as stalePresets
 * rather than silently dropped or left to break the composer.
 *
 * videoRetentionHours / monthlyRecordingLimitMinutes are stringified here
 * (String(value)) because each resolves to `number | sentinel`, and the SDL
 * types both as String so the sentinel ("forever" / "none") can cross the
 * wire verbatim. The frontend parses the string back with the same rule.
 *
 * transcriptsSettings is a non-null root field (TranscriptsSettingsInfo!,
 * src/graphql/schemas/index.ts), so a throw anywhere in here does not just
 * null out one field — GraphQL null-bubbles the whole response, and Task 6
 * wires this query into the composer-open path every user hits. The
 * prompt_library / agents lookups below exist only to classify presets as
 * live vs stale for display, never to decide whether this query can answer
 * at all (spec §6: an unreadable settings row must never stop a composer
 * opening, and that applies just as much to this derived lookup). Each read
 * is guarded independently and logged the same way the settings store's own
 * read degrades (transcripts-settings.ts's getTranscriptsSettings); on
 * either failure we cannot trust a partial id set, so this falls back to
 * treating every stored preset as live rather than risk misreporting a real
 * preset as stale.
 */
export const buildTranscriptsSettingsInfo = async () => {
  const resolved = await resolveTranscriptsSettings();

  let livePromptIds: Set<string> | null = null;
  try {
    const { db } = await postgresClient();
    const promptRows: { id: string }[] = await db.from("prompt_library").select("id");
    livePromptIds = new Set(promptRows.map((row) => String(row.id)));
  } catch (err) {
    console.warn(
      "[EXULU] Could not read prompt_library for the Transcripts settings page:",
      (err as Error).message,
    );
  }

  let liveAgentIds: Set<string> | null = null;
  try {
    const { db } = await postgresClient();
    const agentRows: { id: string }[] = await db.from("agents").select("id");
    liveAgentIds = new Set(agentRows.map((row) => String(row.id)));
  } catch (err) {
    console.warn(
      "[EXULU] Could not read agents for the Transcripts settings page:",
      (err as Error).message,
    );
  }

  const { live, stale } =
    livePromptIds && liveAgentIds
      ? filterLivePresets(resolved.summaryPresets.value, livePromptIds, liveAgentIds)
      : { live: resolved.summaryPresets.value, stale: [] };

  return {
    botName: resolved.botName,
    notifyChat: resolved.notifyChat,
    recordersMayOverrideBot: resolved.recordersMayOverrideBot,
    defaultRightsMode: resolved.defaultRightsMode,
    summaryPresets: { value: live, source: resolved.summaryPresets.source },
    videoRetentionHours: {
      value: String(resolved.videoRetentionHours.value),
      source: resolved.videoRetentionHours.source,
    },
    storeVideoLocally: resolved.storeVideoLocally,
    monthlyRecordingLimitMinutes: {
      value: String(resolved.monthlyRecordingLimitMinutes.value),
      source: resolved.monthlyRecordingLimitMinutes.source,
    },
    videoStorageCostPerHour: resolved.videoStorageCostPerHour,
    stalePresets: stale,
  };
};

// Just enough of the agents table for applyAccessControl: its name (the
// entity-type gate) and that it is RBAC-controlled.
const AGENTS_ACCESS_TABLE = {
  name: { singular: "agent", plural: "agents" },
  RBAC: true,
  fields: [],
} as unknown as ExuluTableDefinition;

/** Database lookups the API-key issuer rules need, for one caller. */
function issuerDeps(db: any, user: any): IssuerDeps {
  return {
    roleExists: async (roleId) => !!(await db.from("roles").select(["id"]).where({ id: roleId }).first()),
    countReadableAgents: async (ids) => {
      try {
        const rows = await applyAccessControl(
          AGENTS_ACCESS_TABLE,
          db.from("agents").select(["id"]).whereIn("id", ids),
          user,
        );
        return Array.isArray(rows) ? rows.length : 0;
      } catch {
        // applyAccessControl throws for a caller with no agents right at
        // all: none of the agents are readable.
        return 0;
      }
    },
  };
}

export function createMutations(
  table: ExuluTableDefinition,
  contexts: ExuluContext[],
  tools: ExuluTool[],
  config: ExuluConfig,
) {
  const tableNamePlural = table.name.plural.toLowerCase();
  const tableNameSingular = table.name.singular.toLowerCase();
  // API keys are users rows of type "api". When a non-super-admin writes
  // one, the issuer rules (utilities/api-key-issuer-rules.ts) decide instead
  // of the users entity-type gate, so `api: "write"` is enough to manage keys
  // and nobody below super admin can touch a super-admin key. Returns the
  // stored row in that case, null for everything else (other tables, super
  // admins, human user rows, unknown ids) — those keep the existing path.
  //
  // A key writing its own row is left on the existing path too: that is the
  // self-service route (favourites etc.), not key management. Companion
  // requests keep their own stricter gate in validateWriteAccess.
  const loadApiKeyRowForIssuer = async (id: unknown, context: any) => {
    if (tableNamePlural !== "users") return null;
    const { db, user } = context;
    if (!user || user.super_admin === true || user.via_companion === true) return null;
    const row = await db.from("users").where({ id }).first();
    if (!row || row.type !== "api") return null;
    if (String(row.id) === String(user.id)) return null;
    return row;
  };

  // `selfService` is passed by the two update mutations only: the keys of the
  // input as the client sent it and, for UpdateOne, the filter the row was
  // found with.
  const validateWriteAccess = async (
    id: string,
    context: any,
    selfService?: { inputKeys: string[]; where?: unknown },
  ) => {
    try {
      const { db, user } = context;
      // A request forwarded by the public companion server writes only through
      // an explicit rbac "write" grant of the kind the row's rights_mode names
      // (user, role or team): no public/private/creator shortcut, no super
      // admin bypass, no "table has no RBAC".
      if (user.via_companion === true) {
        const row =
          table.RBAC === true
            ? await db.from(tableNamePlural).select(["rights_mode"]).where({ id }).first()
            : undefined;
        const grant =
          !!row &&
          (await hasCompanionWriteGrant(db, table.name.singular, id, user, row.rights_mode));
        if (grant) return true;
        throw new Error("Insufficient permissions to edit this record");
      }
      if (user.super_admin === true) {
        return true; // todo roadmap - scoping api users to specific resources
      }

      // A person saving their own favourites or personal system prompt does
      // not need `users: write` — see USER_SELF_SERVICE_FIELDS. Everything
      // else on the users table stays behind the entity-type gate below.
      const ownSelfServiceWrite =
        !!selfService &&
        isOwnUserSelfServiceWrite({
          tableNamePlural: table.name.plural,
          user,
          rowId: id,
          ...selfService,
        });

      if (
        !user.super_admin &&
        !ownSelfServiceWrite &&
        (table.name.plural === "agents" ||
          table.name.plural === "workflow_templates" ||
          table.name.plural === "variables" ||
          table.name.plural === "users" ||
          table.name.plural === "test_cases" ||
          table.name.plural === "eval_sets" ||
          table.name.plural === "eval_runs") &&
        (!user.role ||
          (!(table.name.plural === "agents" && user.role.agents === "write") &&
            !(table.name.plural === "workflow_templates" && user.role.workflows === "write") &&
            !(table.name.plural === "variables" && user.role.variables === "write") &&
            !(table.name.plural === "users" && user.role.users === "write") &&
            !(
              (table.name.plural === "test_cases" ||
                table.name.plural === "eval_sets" ||
                table.name.plural === "eval_runs") &&
              user.role.evals === "write"
            )))
      ) {
        console.error(
          "Access control error: no role found for current user or no access to entity type.",
        );
        // Return empty result on error
        throw new Error(
          "Access control error: no role found for current user or no access to entity type.",
        );
      }

      // Check if this table has RBAC enabled or legacy access control fields
      const hasRBAC = table.RBAC === true;

      if (!hasRBAC) {
        return true; // No access control needed
      }

      const record = await db
        .from(tableNamePlural)
        .select(["rights_mode", "created_by"])
        .where({ id })
        .first();

      if (!record) {
        throw new Error("Record not found");
      }

      // Check if record is public (any user can edit) -- except a skill:
      // for skills "public" grants read and use, not write (decision
      // 2026-11-18), the same rule as the REST skill routes and skill tools.
      if (record.rights_mode === "public") {
        if (table.name.plural !== "skills") return true;
        if (await canWritePublicSkill(db, { id, ...record }, user)) return true;
        throw new Error("Only the owners of a public skill can change it.");
      }

      // Check if record is private and user is creator. `created_by` is a
      // text column on context item tables (exulu/context.ts) while `user.id`
      // is an integer SERIAL, so compare them as strings — a raw `===` fails
      // for the legitimate creator ("1" === 1 → false). Matches the
      // normalization in utils/check-record-access.ts.
      if (record.rights_mode === "private") {
        if (record.created_by != null && String(record.created_by) === String(user.id)) {
          return true;
        }
        throw new Error("Only the creator can edit this private record");
      }

      // The creator can always edit their own record, regardless of how it is
      // shared. checkRecordAccess (reads) already grants the creator access in
      // every rights_mode; without the same fallback here, sharing your own
      // record via rbac (users/roles/teams) locks you out of editing it.
      if (record.created_by != null && String(record.created_by) === String(user.id)) {
        return true;
      }

      // Check if user has write access via RBAC table
      if (record.rights_mode === "users") {
        const rbacRecord = await db
          .from("rbac")
          .where({
            entity: table.name.singular,
            target_resource_id: id,
            access_type: "User",
            user_id: user.id,
            rights: "write",
          })
          .first();

        if (rbacRecord) {
          return true;
        }
        throw new Error("Insufficient user permissions to edit this record");
      }

      // Check if user has write access via role in RBAC table
      if (record.rights_mode === "roles" && user.role) {
        const rbacRecord = await db
          .from("rbac")
          .where({
            entity: table.name.singular,
            target_resource_id: id,
            access_type: "Role",
            // auth.ts hydrates user.role into the full roles row when it
            // exists; unhydrated it is still the uuid string.
            role_id: user.role?.id ?? user.role,
            rights: "write",
          })
          .first();

        if (rbacRecord) {
          return true;
        }
        throw new Error("Insufficient role permissions to edit this record");
      }

      // Check if user has write access via team in RBAC table
      if (record.rights_mode === "teams" && user.team) {
        const rbacRecord = await db
          .from("rbac")
          .where({
            entity: table.name.singular,
            target_resource_id: id,
            access_type: "Team",
            // Same best-effort hydration as user.role above.
            team_id: user.team?.id ?? user.team,
            rights: "write",
          })
          .first();

        if (rbacRecord) {
          return true;
        }
        throw new Error("Insufficient team permissions to edit this record");
      }
      throw new Error("Insufficient permissions to edit this record");
    } catch (error) {
      console.error("Write access validation error:", error);
      throw error;
    }
  };

  // A copied binding would confer control of another user's provider bot.
  // Leave upload and microphone jobs on their existing paths.
  async function guardMeetingJob(db: any, id: string, operation: "copy" | "remove" | "update") {
    if (tableNamePlural !== "transcription_jobs") return;
    const row = await db(tableNamePlural).where({ id }).select("source", "status").first();
    if (row?.source === "recall" && (operation === "copy" || ["queued", "transcribing"].includes(row.status))) {
      throw new Error("Use the dedicated meeting controls for this job.");
    }
  }

  function guardMeetingFields(input: Record<string, unknown>, upsert = false) {
    if (tableNamePlural !== "transcription_jobs") return;
    if (upsert || input.source === "recall" || Object.keys(input).some(field =>
      ["recall_bot_id", "recall_recording_id", "recall_transcript_id", "bot_status"].includes(field))) {
      throw new Error("Only the meeting service can assign a provider bot.");
    }
  }

  const mutations = {
    [`${tableNamePlural}CopyOneById`]: async (_, args, context, info) => {
      const { db } = context;
      const requestedFields = getRequestedFields(info);
      let { id } = args;

      if (!id) {
        throw new Error("ID is required for copying a record.");
      }

      // A copy of a users row would clone its rights (role, super_admin,
      // key scope) under a new identity: creating users is super-admin-only,
      // and API keys are issued through CreateOne where the issuer rules run.
      if (table.name.singular === "user" && context.user?.super_admin !== true) {
        throw new Error("You are not authorized to create users");
      }

      await validateWriteAccess(id, context);
      await guardMeetingJob(db, id, "copy");

      const item = await db.from(tableNamePlural).select("*").where({ id }).first();
      if (!item) {
        throw new Error("Record not found");
      }
      // The copy is the source row under a new id: never a super-admin key.
      if (table.name.singular === "user") {
        assertNoSuperAdminKey(undefined, item);
        assertPlatformKeyHasRole(undefined, item);
      }
      // A session naming the Sidekick needs someone who may use it (ee/sidekick/gates.ts).
      const sidekickRefusal = sidekickSessionWriteRefusal({ table: tableNamePlural, agent: item.agent, user: context.user });
      if (sidekickRefusal) throw new Error(sidekickRefusal);

      // A copy starts without server-owned columns (skills.request_approvals): it must be reviewed afresh.
      for (const field of SERVER_OWNED_FIELDS[tableNamePlural] ?? []) delete item[field];

      // For copied records we set the rights
      // mode to private and the created_by to
      // the current user.
      if (item.rights_mode) {
        item.rights_mode = "private";
      }

      // Never auto-publish a copy: force guest_access off so the copy is not
      // instantly reachable as a public agent even if the source was published.
      // Other guest fields (auth_mode, welcome message, etc.) are left as-is
      // so the owner can re-enable guest access intentionally.
      if (tableNamePlural === "agents" && "guest_access" in item) {
        item.guest_access = false;
      }

      if (item.created_at) {
        item.created_at = new Date();
      }
      if (item.createdAt) {
        item.createdAt = new Date();
      }
      if (item.updated_at) {
        item.updated_at = new Date();
      }
      if (item.updatedAt) {
        item.updatedAt = new Date();
      }
      if (item.created_by) {
        item.created_by = context.user.id;
      }
      if (item.createdBy) {
        item.createdBy = context.user.id;
      }

      if (item.name) {
        item.name = item.name + " (Copy)";
      }

      // Check for each field if it is a json field, and if
      // so, check if it is an object or array and convert
      // it to a string.
      Object.keys(item).forEach((key) => {
        if (table.fields.find((field) => field.name === key)?.type === "json") {
          if (typeof item[key] === "object" || Array.isArray(item[key])) {
            item[key] = JSON.stringify(item[key]);
          }
        }
      });

      const insert = db(tableNamePlural)
        .insert({
          ...item,
          id: db.fn.uuid(),
        })
        .returning("*");

      const result = await insert;
      if (!result[0]) {
        throw new Error("Failed to copy record.");
      }
      if (tableNamePlural === "agents") auditSearchPolicy(context.user.id, result[0]);
      return {
        item: finalizeRequestedFields({
          args,
          table,
          requestedFields,
          contexts,
          tools,
          result: result[0],
          user: context.user,
        }),
      };
    },
    [`${tableNamePlural}CreateOne`]: async (_, args, context, info) => {
      const { db } = context;
      const requestedFields = getRequestedFields(info);
      let { input } = args;
      guardMeetingFields(input, args.upsert);
      // A session naming the Sidekick needs someone who may use it (ee/sidekick/gates.ts).
      const sidekickRefusal = sidekickSessionWriteRefusal({ table: tableNamePlural, agent: input?.agent, user: context.user });
      if (sidekickRefusal) throw new Error(sidekickRefusal);
      // Same gate as the update path (validateWriteAccess): creating a variable needs the right.
      if (tableNamePlural === "variables" && !canWriteVariables(context.user)) {
        throw new Error("Access control error: no role found for current user or no access to entity type.");
      }
      if (tableNamePlural === "agents" && input.tools !== undefined) {
        if (!context.user?.super_admin && context.user?.role?.agents !== "write") {
          throw new Error("Agent write access required to configure tools.");
        }
        if (args.upsert && input.id && await db("agents").where({id:input.id}).first()) {
          await validateWriteAccess(input.id, context);
        }
      }

      // Handle RBAC input
      const rbacData = input.RBAC;
      delete input.RBAC;

      // Remove created_by field to prevent mutation
      delete input.created_by;

      input = encryptSensitiveFields(input);

      if (table.RBAC) {
        input.created_by = context.user.id;
      }

      // Only super admins create users. The one exception is an API key (a
      // users row of type "api") issued by someone with the api right, bounded
      // by the issuer rules: own role unless they may assign roles, only
      // agents they can read.
      if (table.name.singular === "user" && context.user?.super_admin !== true) {
        input = await prepareApiKeyCreate(context.user, input, issuerDeps(db, context.user));
      }
      // Never a super-admin key, whoever issues it (super admins included).
      // An upsert may land on a stored row and merge into it: judge the result.
      if (table.name.singular === "user") {
        const stored = args.upsert && input.id != null ? await db.from("users").where({ id: input.id }).first() : undefined;
        assertNoSuperAdminKey(stored, input);
        // A Platform key acts with a role (after prepareApiKeyCreate filled one in).
        assertPlatformKeyHasRole(stored, input);
      }

      if (table.type === "items") {
        await assertItemFileKeysReadable({
          input,
          user: context.user,
          s3prefix: config?.fileUploads?.s3prefix,
          // An upsert may land on an existing row, whose stored keys stay valid.
          loadExisting: async () => {
            if (!args.upsert) return null;
            if (input.id) return db.from(tableNamePlural).where({ id: input.id }).first();
            if (input.external_id) return db.from(tableNamePlural).where({ external_id: input.external_id }).first();
            return null;
          },
        });
      }

      if (table.name.singular === "user" && input.email) {
        input.email = String(input.email).trim().toLowerCase();
      }

      if (table.name.singular === "user" && input.password) {
        input.password = await bcrypt.hash(input.password, SALT_ROUNDS);
      }

      if (table.name.singular === "agent") {
        input = await applyAgentGuestFieldTransforms(input);
      }

      // Validation only, no merge (Task 4 fix round 2, Important 1): a
      // create has no existing row, so `merge` is never passed and
      // prepareItemWrite's merge branch never applies -- its result is
      // discarded and `input` keeps flowing downstream exactly as before;
      // the only effect of this call is throwing on a schema violation.
      // Closes the same gap `context.ts`'s `createItem` closes for the tool
      // path -- including `upsert: true` below (`insert.onConflict().merge()`),
      // which is an update in disguise that bulk import uses.
      const createValidation = prepareItemWrite({ fields: table.fields, existing: null, input });
      if (!createValidation.ok) {
        throw new Error(createValidation.message);
      }

      // Check for each field if it is a json field, and if
      // so, check if it is an object or array and convert
      // it to a string.
      Object.keys(input).forEach((key) => {
        if (table.fields.find((field) => field.name === key)?.type === "json") {
          if (typeof input[key] === "object" || Array.isArray(input[key])) {
            input[key] = JSON.stringify(input[key]);
          }
        }
      });

      if (!input.id) {
        const idField = table.fields.find((field) => field.name === "id");
        if (!idField || idField?.type !== "number") {
          input.id = db.fn.uuid();
        }
      }

      // Honor an explicitly provided rights_mode (bulk import batch access);
      // absent still means "private". Invalid values are rejected rather than
      // silently downgraded. CopyOneById intentionally keeps forcing private.
      if (table.RBAC && input.rights_mode != null && !VALID_RIGHTS_MODES.includes(input.rights_mode)) {
        throw new Error(
          `Invalid rights_mode "${input.rights_mode}" — expected one of: ${VALID_RIGHTS_MODES.join(", ")}`,
        );
      }

      // We need to retrieve all the columns for potential post processing
      // operations that might need to be performed on the fields.
      const columns = await db(tableNamePlural).columnInfo();
      const insert = db(tableNamePlural)
        .insert({
          ...input,
          ...(table.RBAC ? { rights_mode: input.rights_mode ?? "private" } : {}),
        })
        .returning(Object.keys(columns));

      // https://knexjs.org/guide/query-builder.html#onconflict
      if (args.upsert) {
        insert.onConflict().merge();
      }

      let results = await insert;
      if (tableNamePlural === "agents" && input.tools !== undefined) auditSearchPolicy(context.user.id, results[0]);

      // WhatsApp channel: never throws, a no-op without the channels licence
      if (tableNamePlural === "agents" && args.upsert) {
        await afterAgentWrite(db, results[0], args.input);
      }

      // Handle RBAC records if provided
      if (table.RBAC && rbacData && results[0]) {
        await handleRBACUpdate(db, table.name.singular, results[0].id, rbacData, []);
      }

      const { job } = await postprocessUpdate({
        table,
        requestedFields,
        contexts,
        tools,
        result: results[0],
        user: context.user.id,
        role: context.user.role?.id,
        config: config,
        operation: "create",
        archiveChanged: args.upsert && input.archived !== undefined,
        generateEmbeddings: args.generateEmbeddings,
      });
      return {
        // Filter result to only include requested fields
        item: finalizeRequestedFields({
          args,
          table,
          requestedFields,
          contexts,
          tools,
          result: results[0],
          user: context.user,
        }),
        job,
      };
    },
    [`${tableNamePlural}UpdateOne`]: async (_, args, context, info) => {
      const { db, req } = context;
      let { where, input } = args;
      // A session naming the Sidekick needs someone who may use it (ee/sidekick/gates.ts).
      const sidekickRefusal = sidekickSessionWriteRefusal({ table: tableNamePlural, agent: input?.agent, user: context.user });
      if (sidekickRefusal) throw new Error(sidekickRefusal);
      // As sent by the client, before RBAC / created_by are stripped below.
      const inputKeys = Object.keys(input ?? {});
      const inputAsSent = { ...(input ?? {}) };

      await validateCreateOrRemoveSuperAdminPermission(tableNamePlural, input, req);

      // For access-controlled tables, validate write access

      // Handle RBAC input
      const rbacData = input.RBAC;
      delete input.RBAC;

      // Remove created_by field to prevent mutation
      delete input.created_by;

      input = encryptSensitiveFields(input);

      if (table.name.singular === "user" && input.email) {
        input.email = String(input.email).trim().toLowerCase();
      }

      if (table.name.singular === "user" && input.password) {
        input.password = await bcrypt.hash(input.password, SALT_ROUNDS);
      }

      if (table.name.singular === "agent") {
        input = await applyAgentGuestFieldTransforms(input);
      }

      const requestedFields = getRequestedFields(info);
      const sanitizedFields = sanitizeRequestedFields(table, requestedFields);

      // Get item and validate access. `where` arrives as the GraphQL
      // [FilterX] shape (e.g. `[{id: {eq: 1}}]`), not Knex's `{col: val}`
      // shape — pass it through applyFilters so each `{field: {op: value}}`
      // translates to the correct Knex builder calls. Without this, Knex
      // iterates the array by numeric index and produces SQL like
      // `WHERE "0" = $1` (the bug fixed here).
      let itemQuery = db.from(tableNamePlural).select(sanitizedFields);
      itemQuery = applyFilters(itemQuery, where, table);
      const item = await itemQuery.first();
      if (!item) {
        throw new Error("Record not found");
      }
      const apiKeyRow = await loadApiKeyRowForIssuer(item.id, context);
      if (apiKeyRow) {
        // Judged on what the client sent, not on the transformed input above.
        input = await prepareApiKeyUpdate(
          context.user,
          apiKeyRow,
          inputAsSent,
          issuerDeps(db, context.user),
        );
      } else {
        await validateWriteAccess(item.id, context, { inputKeys, where: where ?? null });
        guardMeetingFields(input ?? {});
        await guardMeetingJob(db, item.id, "update");
      }
      if (table.type === "items") {
        await assertItemFileKeysReadable({
          input,
          user: context.user,
          s3prefix: config?.fileUploads?.s3prefix,
          loadExisting: () => db.from(tableNamePlural).where({ id: item.id }).first(),
        });
      }

      // The same chokepoint UpdateOneById routes through
      // (src/exulu/item-write.ts) -- a third write path with its own rules
      // is not a chokepoint. `item` above is deliberately NOT reused as
      // `existing` here: it was fetched with `sanitizedFields` (only the
      // columns the caller's response selection asked for), which may well
      // omit the very json field being merged -- feeding that in would make
      // mergeJson treat an unrequested field as empty and silently drop
      // every stored key the patch didn't just mention. A full-row fetch,
      // same as UpdateOneById's, avoids that.
      //
      // Gated on `args.merge?.length` (Task 4 fix round 2, Important 3):
      // `prepareItemWrite` only ever reads `existing` inside its merge
      // branch, so with no `merge` on this call (every caller today) this
      // row is never consulted -- fetching it anyway was one wasted extra
      // round trip, with a full `SELECT *`, on EVERY update of EVERY table
      // in the system, dragging a context's longText columns and the
      // generated `fts` tsvector along for no reason.
      const existingRow = args.merge?.length ? await db.from(tableNamePlural).where({ id: item.id }).first() : null;
      const prepared = prepareItemWrite({
        fields: table.fields,
        existing: existingRow ?? null,
        input,
        merge: args.merge,
      });
      if (!prepared.ok) {
        throw new Error(prepared.message);
      }
      input = prepared.values;

      // Check for each field if it is a json field, and if
      // so, check if it is an object or array and convert
      // it to a string.
      Object.keys(input).forEach((key) => {
        if (table.fields.find((field) => field.name === key)?.type === "json") {
          if (typeof input[key] === "object" || Array.isArray(input[key])) {
            input[key] = JSON.stringify(input[key]);
          }
        }
      });

      // We need to retrieve all the columns for potential post processing
      // operations that might need to be performed on the fields.
      const columns = await db(tableNamePlural).columnInfo();

      // Never a super-admin key, for every caller: judged on the stored row
      // (in full; `item` holds only the requested columns) plus this input.
      if (table.name.singular === "user") {
        const stored = await db.from("users").where({ id: item.id }).first();
        assertNoSuperAdminKey(stored, input);
        // A Platform key keeps a role; edits that leave `role` alone still pass.
        assertPlatformKeyHasRole(stored, input);
      }

      // Update item. Knex `.update().returning(cols)` resolves to an ARRAY
      // of updated rows (one entry per matched row). Update-by-primary-key
      // matches at most one, so destructure the first element — downstream
      // code (`result.id`, RBAC lookups, postprocessUpdate, finalizeRequestedFields)
      // expects a single object, not an array.
      // A key `prepareItemWrite` wrote with value `undefined` compiles to
      // the identical SQL as omitting it (checked against the installed
      // knex in item-write-parity.test.ts) -- already a safe no-op here.
      const [result] = await db(tableNamePlural)
        .where({ id: item.id })
        .update({
          ...input,
          updatedAt: new Date(),
        })
        .returning(Object.keys(columns));

      if (!result?.id) {
        throw new Error("Something went wrong with the update, no id returned.");
      }

      // WhatsApp channel: never throws, a no-op without the channels licence
      if (tableNamePlural === "agents") {
        if (args.input.tools !== undefined) auditSearchPolicy(context.user.id, result);
        await afterAgentWrite(db, result, args.input);
      }

      // Update RBAC records if provided
      if (table.RBAC && rbacData && result.id) {
        const existingRbacRecords = await db
          .from("rbac")
          .where({
            entity: table.name.singular,
            target_resource_id: result.id,
          })
          .select("*");

        await handleRBACUpdate(db, table.name.singular, result.id, rbacData, existingRbacRecords);
      }

      const { job } = await postprocessUpdate({
        table,
        requestedFields,
        contexts,
        tools,
        result,
        user: context.user.id,
        role: context.user.role?.id,
        config,
        operation: "update",
        archiveChanged: input.archived !== undefined,
        generateEmbeddings: args.generateEmbeddings,
      });
      return {
        item: finalizeRequestedFields({
          args,
          table,
          requestedFields,
          contexts,
          tools,
          result,
          user: context.user.id,
        }),
        job,
      };
    },
    [`${tableNamePlural}UpdateOneById`]: async (_, args, context, info) => {
      const { db, req } = context;
      let { id, input } = args;
      // A session naming the Sidekick needs someone who may use it (ee/sidekick/gates.ts).
      const sidekickRefusal = sidekickSessionWriteRefusal({ table: tableNamePlural, agent: input?.agent, user: context.user });
      if (sidekickRefusal) throw new Error(sidekickRefusal);

      // The companion server may edit content, never who may see or change a
      // row, nor its id. Refused loudly (not stripped) and before anything is
      // written.
      if (
        context.user?.via_companion === true &&
        ["rights_mode", "RBAC", "created_by", "id"].some((key) =>
          Object.prototype.hasOwnProperty.call(input ?? {}, key),
        )
      ) {
        throw new Error("Access rights of a row cannot be changed through the companion server.");
      }
      if (context.user?.via_companion === true && args.generateEmbeddings === true) {
        throw new Error("Embedding generation cannot be requested through the companion server.");
      }

      await validateCreateOrRemoveSuperAdminPermission(tableNamePlural, input, req);

      // For access-controlled tables, validate write access
      const apiKeyRow = await loadApiKeyRowForIssuer(id, context);
      if (apiKeyRow) {
        input = await prepareApiKeyUpdate(
          context.user,
          apiKeyRow,
          input ?? {},
          issuerDeps(db, context.user),
        );
      } else {
        await validateWriteAccess(id, context, { inputKeys: Object.keys(input ?? {}) });
        guardMeetingFields(input ?? {});
        await guardMeetingJob(db, id, "update");
      }
      if (table.type === "items") {
        await assertItemFileKeysReadable({
          input,
          user: context.user,
          s3prefix: config?.fileUploads?.s3prefix,
          loadExisting: () => db.from(tableNamePlural).where({ id }).first(),
        });
      }

      // Handle RBAC input
      const rbacData = input.RBAC;
      delete input.RBAC;

      // Remove created_by field to prevent mutation
      delete input.created_by;

      input = encryptSensitiveFields(input);

      if (table.name.singular === "user" && input.email) {
        input.email = String(input.email).trim().toLowerCase();
      }

      if (table.name.singular === "user" && input.password) {
        input.password = await bcrypt.hash(input.password, SALT_ROUNDS);
      }

      if (table.name.singular === "agent") {
        input = await applyAgentGuestFieldTransforms(input);
      }

      // The same chokepoint the tool path routes through (context.ts's
      // updateItem, src/exulu/item-write.ts): validates a declared json
      // schema against the incoming value and, for a field named in
      // `merge`, combines it with the stored value instead of replacing it.
      // This mutation never reads the row before writing it otherwise, so
      // fetch it fresh here purely to have an "existing" value for
      // mergeJson -- validation itself only ever looks at the INCOMING
      // value (see prepareItemWrite's own doc comment), never at this row.
      //
      // Gated on `args.merge?.length` (Task 4 fix round 2, Important 3):
      // `prepareItemWrite` only reads `existing` inside its merge branch, so
      // with no `merge` on this call this row is never consulted -- fetching
      // it anyway was a wasted extra `SELECT *` round trip on every update of
      // every table, dragging a context's longText columns and the
      // generated `fts` tsvector along for nothing.
      const existingRow = args.merge?.length ? await db.from(tableNamePlural).where({ id }).first() : null;
      const prepared = prepareItemWrite({
        fields: table.fields,
        existing: existingRow ?? null,
        input,
        merge: args.merge,
      });
      if (!prepared.ok) {
        throw new Error(prepared.message);
      }
      input = prepared.values;

      // Check for each field if it is a json field, and if
      // so, check if it is an object or array and convert
      // it to a string.
      Object.keys(input).forEach((key) => {
        if (table.fields.find((field) => field.name === key)?.type === "json") {
          if (typeof input[key] === "object" || Array.isArray(input[key])) {
            input[key] = JSON.stringify(input[key]);
          }
        }
      });

      // A key `prepareItemWrite` wrote with value `undefined` (an
      // `.optional()`/`.default()` json schema legitimately allows this,
      // though neither GraphQL's JSON scalar nor the AI SDK's own
      // `params[key] !== undefined` guard can actually produce one in
      // practice today) is not a column to null out -- confirmed against
      // the installed knex: `.update({ x: undefined })` compiles to the
      // IDENTICAL SQL as omitting `x` entirely, so it is already a safe
      // no-op on that column with no change needed here.
      //
      // Never a super-admin key, for every caller: judged on the stored row plus this input.
      if (table.name.singular === "user") {
        const stored = await db.from("users").where({ id }).first();
        assertNoSuperAdminKey(stored, input);
        // A Platform key keeps a role; edits that leave `role` alone still pass.
        assertPlatformKeyHasRole(stored, input);
      }
      await db(tableNamePlural)
        .where({ id })
        .update({
          ...input,
          updatedAt: new Date(),
        });

      // Handle RBAC records if provided
      if (table.RBAC && rbacData) {
        const existingRbacRecords = await db
          .from("rbac")
          .where({
            entity: table.name.singular,
            target_resource_id: id,
          })
          .select("*");

        await handleRBACUpdate(db, table.name.singular, id, rbacData, existingRbacRecords);
      }

      const requestedFields = getRequestedFields(info);
      // We need to retrieve all the columns for potential post processing
      // operations that might need to be performed on the fields.
      const columns = await db(tableNamePlural).columnInfo();
      const result = await db
        .from(tableNamePlural)
        .select(Object.keys(columns))
        .where({ id })
        .first();

      // WhatsApp channel: never throws, a no-op without the channels licence
      if (tableNamePlural === "agents") {
        if (args.input.tools !== undefined) auditSearchPolicy(context.user.id, result);
        await afterAgentWrite(db, result, args.input);
      }
      const { job } = await postprocessUpdate({
        table,
        requestedFields,
        contexts,
        tools,
        result,
        user: context.user.id,
        role: context.user.role?.id,
        config,
        operation: "update",
        archiveChanged: input.archived !== undefined,
        generateEmbeddings: args.generateEmbeddings,
      });
      return {
        item: finalizeRequestedFields({
          args,
          table,
          requestedFields,
          contexts,
          tools,
          result,
          user: context.user.id,
        }),
        job,
      };
    },
    [`${tableNamePlural}RemoveOneById`]: async (_, args, context, info) => {
      const { id } = args;
      const { db } = context;

      // For access-controlled tables, validate write access
      const apiKeyRow = await loadApiKeyRowForIssuer(id, context);
      if (apiKeyRow) {
        assertApiKeyRemovable(context.user, apiKeyRow);
      } else {
        await validateWriteAccess(id, context);
      }

      const requestedFields = getRequestedFields(info);
      const sanitizedFields = sanitizeRequestedFields(table, requestedFields);
      const result = await db.from(tableNamePlural).select(sanitizedFields).where({ id }).first();

      if (!result) {
        throw new Error("Record not found");
      }

      if (table.type === "items") {
        const context = contexts.find((context) => context.id === table.id);
        if (!context) {
          throw new Error("Context " + table.id + " not found in registry.");
        }
        const chunksTableExists = await context.chunksTableExists();
        if (chunksTableExists) {
          await deleteChunks(db, context.id, { source: result.id });
        }
      }

      await guardMeetingJob(db, id, "remove");
      await db(tableNamePlural).where({ id }).del();

      if (table.RBAC) {
        await db
          .from("rbac")
          .where({
            entity: table.name.singular,
            target_resource_id: id,
          })
          .del();
      }

      await postprocessDeletion({
        table,
        requestedFields,
        contexts,
        tools,
        result,
      });

      // No foreign keys on the channel tables: remove the agent's WhatsApp channels and links.
      // Last, after everything that existed before; never throws, a no-op without the licence.
      if (tableNamePlural === "agents") {
        await afterAgentDelete(db, id);
      }
      if (tableNamePlural === "users") {
        await afterUserDeleteBestEffort(db, id);
      }
      return finalizeRequestedFields({
        args,
        table,
        requestedFields,
        contexts,
        tools,
        result,
        user: context.user.id,
      });
    },
    [`${tableNamePlural}RemoveOne`]: async (_, args, context, info) => {
      const { where } = args;
      const { db } = context;

      const requestedFields = getRequestedFields(info);
      const sanitizedFields = sanitizeRequestedFields(table, requestedFields);
      // `where` is the GraphQL [FilterX] shape, not Knex's {col: val}.
      // applyFilters translates `[{id: {eq: 1}}]` into the correct builder
      // calls; passing it raw to .where() produces SQL like `WHERE "0" = $1`.
      let lookupQuery = db.from(tableNamePlural).select(sanitizedFields);
      lookupQuery = applyFilters(lookupQuery, where, table);
      const result = await lookupQuery.first();
      if (!result) {
        throw new Error("Record not found");
      }
      // For access-controlled tables, validate write access
      const apiKeyRow = await loadApiKeyRowForIssuer(result.id, context);
      if (apiKeyRow) {
        assertApiKeyRemovable(context.user, apiKeyRow);
      } else {
        await validateWriteAccess(result.id, context);
      }

      if (table.type === "items") {
        const context = contexts.find((context) => context.id === table.id);
        if (!context) {
          throw new Error("Context " + table.id + " not found in registry.");
        }
        const chunksTableExists = await context.chunksTableExists();
        if (chunksTableExists) {
          await deleteChunks(db, context.id, { source: result.id });
        }
      }

      // Delete by the resolved id — safer than re-applying the filter and
      // matches the UpdateOne pattern above (`.where({id: item.id})`).
      await guardMeetingJob(db, result.id, "remove");
      await db(tableNamePlural).where({ id: result.id }).del();
      await postprocessDeletion({
        table,
        requestedFields,
        contexts,
        tools,
        result,
      });

      // see RemoveOneById: last, never throws, a no-op without the licence
      if (tableNamePlural === "agents") {
        await afterAgentDelete(db, result.id);
      }
      if (tableNamePlural === "users") {
        await afterUserDeleteBestEffort(db, result.id);
      }
      return finalizeRequestedFields({
        args,
        table,
        requestedFields,
        contexts,
        tools,
        result,
        user: context.user.id,
      });
    },
  };

  if (table.type === "items") {
    if (table.processor) {
      mutations[`${tableNameSingular}ProcessItem`] = async (
        _,
        args,
        context,
        info,
      ): Promise<{
        message: string;
        results: string[];
        jobs: string[];
      }> => {
        if (!context.user?.super_admin) {
          throw new Error(
            "You are not authorized to process fields via API, user must be super admin.",
          );
        }
        if (!args.item) {
          throw new Error("Item argument missing, the item argument is required.");
        }
        const { db } = context;
        let query = db.from(tableNamePlural).select("*").where({ id: args.item });
        query = applyAccessControl(table, query, context.user);
        const item = await query.first();

        if (!item) {
          throw new Error("Item not found, or your user does not have access to it.");
        }

        const exists = contexts.find((context) => context.id === table.id);

        if (!exists) {
          throw new Error(`Context ${table.id} not found.`);
        }

        return contextItemsProcessorHandler(
          exists,
          config,
          [item],
          context.user.id,
          context.user.role?.id,
        );
      };

      mutations[`${tableNameSingular}ProcessItems`] = async (
        _,
        args,
        context,
        info,
      ): Promise<{
        message: string;
        results: string[];
        jobs: string[];
      }> => {
        if (!context.user?.super_admin) {
          throw new Error(
            "You are not authorized to process fields via API, user must be super admin.",
          );
        }
        const { limit = 10, filters = [], sort } = args;
        const { db } = context;

        const { items } = await itemsPaginationRequest({
          db,
          limit,
          page: 0,
          filters,
          sort,
          table,
          user: context.user,
          fields: "*",
        });

        const exists = contexts.find((context) => context.id === table.id);

        if (!exists) {
          throw new Error(`Context ${table.id} not found.`);
        }

        return contextItemsProcessorHandler(
          exists,
          config,
          items,
          context.user.id,
          context.user.role?.id,
        );
      };
    }
    mutations[`${tableNameSingular}ExecuteSource`] = async (_, args, context, info) => {
      console.log("[EXULU] Executing source", args);

      if (!context.user?.super_admin) {
        throw new Error(
          "You are not authorized to execute sources via API, user must be super admin.",
        );
      }

      if (!args.source) {
        throw new Error("Source argument missing, the source argument is required.");
      }

      const exists = contexts.find((context) => context.id === table.id);

      if (!exists) {
        throw new Error(`Context ${table.id} not found.`);
      }

      const source = exists.sources.find((source) => source.id === args.source);

      if (!source) {
        throw new Error(`Source ${args.source} not found in context ${exists.id}.`);
      }

      if (source?.config?.queue) {
        console.log("[EXULU] Executing source function in queue mode");
        const queue = await source.config.queue;

        if (!queue) {
          throw new Error(`Queue not found for source ${source.id}.`);
        }

        const job = await queue.queue?.add(source.id, {
          source: source.id,
          context: exists.id,
          type: "source",
          inputs: args.inputs,
          user: context.user.id,
          role: context.user.role?.id,
        });

        console.log("[EXULU] Source function job scheduled", job.id);

        return {
          message: "Job scheduled for source execution.",
          jobs: [job?.id],
          items: [],
        };
      }

      console.log("[EXULU] Executing source function directly");
      const result = await source.execute({
        ...args.inputs,
        exuluConfig: config,
      });

      let jobs: string[] = [];
      let items: string[] = [];

      for (const item of result) {
        const { item: createdItem, job } = await exists.createItem(
          item,
          config,
          context.user.id,
          context.user.role?.id,
          item.external_id || item.id ? true : false,
        );

        if (job) {
          jobs.push(job);
          console.log(
            `[EXULU] Scheduled job through source update job for item ${createdItem.id} (Job ID: ${job})`,
          );
        }

        if (createdItem.id) {
          items.push(createdItem.id);
          console.log(`[EXULU] created item through source update job ${createdItem.id}`);
        }
      }

      await updateStatistic({
        name: "count",
        label: source.id,
        type: STATISTICS_TYPE_ENUM.SOURCE_UPDATE as STATISTICS_TYPE,
        trigger: "api",
        count: 1,
        user: context?.user?.id,
        role: context?.user?.role?.id,
      });

      return {
        message: "Items created successfully.",
        jobs,
        items,
      };
    };
    // Any authenticated user may start/cancel a server-side bulk import for
    // this context -- no super_admin gate (unlike ExecuteSource above):
    // per-row write checks happen in the worker (worker-deps.ts's canWrite),
    // not here. Both mutations share the same "import" queue handle, built
    // once here rather than duplicating the { add, getJob } adapter in each
    // resolver.
    //
    // Only `ExuluQueues.register(...)` itself throws the missing-licence
    // error (ee/queues/queues.ts, a synchronous throw, reached here through
    // registerImportQueue) -- that's the only failure QUEUES_NOT_LICENSED
    // should ever mask. `.use()` throws
    // separately (e.g. no Redis server configured, or a connection timeout)
    // and must surface as-is: swallowing a real Redis outage behind
    // "QUEUES_NOT_LICENSED" would send an operator chasing a licensing
    // problem that doesn't exist.
    const getImportQueue = async () => {
      let registered;
      try {
        registered = registerImportQueue();
      } catch (error: unknown) {
        throw new Error("QUEUES_NOT_LICENSED");
      }

      let importQueue;
      try {
        importQueue = await registered.use();
      } catch (error: unknown) {
        console.error("[EXULU] import queue unavailable", error);
        throw error;
      }

      return {
        add: (name: string, data: unknown, opts: unknown) => importQueue.queue.add(name, data, opts as any),
        getJob: (id: string) => importQueue.queue.getJob(id),
      };
    };
    mutations[`${tableNameSingular}StartImport`] = async (_, args, context, info) => {
      if (!context.user) {
        throw new Error("NOT_AUTHORIZED");
      }
      // `ExuluTableDefinition.id` is optional (only context-backed tables
      // carry one); startImport needs a real context id to key the gate,
      // trigger_metadata and the item table off.
      if (!table.id) {
        throw new Error("CONTEXT_NOT_FOUND");
      }

      const queue = await getImportQueue();

      try {
        return await startImport(
          {
            db: context.db,
            config,
            queue,
            user: context.user,
            // Mirrors ExecuteSource's own `exists` lookup above, as a
            // predicate rather than a one-shot find (start-import.ts needs
            // it before it knows the id is even valid).
            contextExists: (id: string) => contexts.some((c) => c.id === id),
          },
          {
            contextId: table.id,
            s3Key: args.input.s3Key,
            fileName: args.input.fileName,
            mapping: args.input.mapping,
            access: args.input.access,
            options: args.input.options,
            // Runs-view provenance (same rule as the workflow-run resolver
            // at src/graphql/schemas/index.ts:1964): API-key callers get
            // "api", everyone else (UI session) gets "ui".
            trigger: context.user.type === "api" ? "api" : "ui",
            totalRows: args.input.totalRows,
          },
        );
      } catch (error: unknown) {
        if (error instanceof StartImportError) {
          throw new Error(error.code);
        }
        throw error;
      }
    };
    mutations[`${tableNameSingular}CancelImport`] = async (_, args, context, info) => {
      if (!context.user) {
        throw new Error("NOT_AUTHORIZED");
      }

      const queue = await getImportQueue();

      try {
        return await cancelImport(
          {
            db: context.db,
            config,
            queue,
            user: context.user,
            contextExists: (id: string) => contexts.some((c) => c.id === id),
          },
          args.jobResultId,
        );
      } catch (error: unknown) {
        if (error instanceof StartImportError) {
          throw new Error(error.code);
        }
        throw error;
      }
    };
    mutations[`${tableNameSingular}GenerateChunks`] = async (_, args, context, info) => {
      // Dont need to validate write access here, as we limit it to super admin only.
      const { db } = await postgresClient();
      const exists = contexts.find((context) => context.id === table.id);
      if (!exists) {
        throw new Error(`Context ${table.id} not found.`);
      }

      const { id, embeddings } = exists;

      const mainTable = getTableName(id);

      // Make sure we get all columns as they are needed for
      // the embeddings generation.
      const columns = await db(mainTable).columnInfo();
      let query = db.from(mainTable).select(Object.keys(columns));

      // Generating all chunks for the context.
      if (!args.where) {
        if (!context.user?.super_admin) {
          throw new Error(
            "You are not authorized to generate all chunks via API, user must be super admin.",
          );
        }

        const { jobs, items } = await embeddings.generate.all(
          config,
          context.user.id,
          context.user.role?.id,
          args.limit,
        );
        return {
          message: "Chunks generated successfully.",
          items: items,
          jobs: jobs.slice(0, 100),
        };
      }

      // Generating chunks for the items in the context
      // that match the where clause.
      query = applyFilters(query, args.where, table);
      query = applyAccessControl(table, query, context.user);

      if (args.limit) {
        query = query.limit(args.limit);
      }

      const items = await query;
      if (items.length === 0) {
        throw new Error("No items found to generate chunks for.");
      }

      const jobs: string[] = [];
      for (const item of items) {
        const { job } = await embeddings.generate.one({
          item,
          user: context.user.id,
          role: context.user.role?.id,
          trigger: "api",
          config: config,
        });
        if (job) {
          jobs.push(job);
        }
      }
      return {
        message: "Chunks generated successfully.",
        items: items.length,
        jobs: jobs.slice(0, 100),
      };
    };
    mutations[`${tableNameSingular}DeleteChunks`] = async (_, args, context, info) => {
      // Dont need to validate write access here, as we limit it to super admin only.
      const { db } = await postgresClient();
      const id = contexts.find((context) => context.id === table.id)?.id;

      if (!id) {
        throw new Error(`Context ${table.id} not found.`);
      }

      if (args.limit != null && (!Number.isSafeInteger(args.limit) || args.limit < 1)) {
        throw new Error("Chunk deletion limit must be a positive integer.");
      }

      if (args.where) {
        // Allow filtering by the parent item of the chunks
        let query = db.from(getTableName(id)).select("id");
        query = applyFilters(query, args.where, table);
        query = applyAccessControl(table, query, context.user);

        if (args.limit) {
          query = query.limit(args.limit);
        }

        const items = await query;

        if (items.length === 0) {
          throw new Error("No items found to delete chunks for.");
        }

        await deleteChunks(db, id, { sources: items.map((item) => item.id) });
        return {
          message: "Chunks deleted successfully.",
          items: items.length,
          jobs: [],
        };
      } else {
        // Delete all chunks for the context if no filter criteria are provided
        if (!context.user?.super_admin) {
          throw new Error(
            "You are not authorized to delete all chunks via API, user must be super admin.",
          );
        }

        const count = await deleteChunks(db, id, args.limit ? { limit: args.limit } : { all: true });

        return {
          message: "Chunks deleted successfully.",
          items: count,
          jobs: [],
        };
      }
    };

    mutations[`${tableNameSingular}BackfillEntities`] = async (_, args, context) => {
      const ctx = contexts.find((c) => c.id === table.id);
      if (!ctx) {
        throw new Error(`Context ${table.id} not found.`);
      }
      if (!context.user) {
        throw new Error("Authentication required to backfill entities.");
      }
      return await ctx.entityLayer.backfill({
        onlyStale: args.onlyStale ?? true,
        limit: args.limit,
      });
    };

    mutations[`${tableNameSingular}PurgeEntityType`] = async (_, args, context) => {
      const ctx = contexts.find((c) => c.id === table.id);
      if (!ctx) {
        throw new Error(`Context ${table.id} not found.`);
      }
      if (!context.user?.super_admin) {
        throw new Error("You are not authorized to purge entity types, user must be super admin.");
      }
      if (!args.type) {
        throw new Error("Entity type is required.");
      }
      return await ctx.entityLayer.purgeType(args.type);
    };

    mutations[`${tableNameSingular}SetEntityModel`] = async (_, args, context) => {
      const ctx = contexts.find((c) => c.id === table.id);
      if (!ctx) {
        throw new Error(`Context ${table.id} not found.`);
      }
      if (!context.user) {
        throw new Error("Authentication required to set the entity extraction model.");
      }
      // Empty / null clears the override and falls back to code / env.
      await setEntityModelSetting(ctx.id, args.model ?? null);
      return await resolveEntityModel(ctx);
    };

    mutations[`${tableNameSingular}SetEmbedder`] = async (_, args, context) => {
      const ctx = contexts.find((c) => c.id === table.id);
      if (!ctx) {
        throw new Error(`Context ${table.id} not found.`);
      }
      // Capture the constructor embedder before anything else touches this
      // instance. If this context has never been hydrated in this process,
      // the bridge assignment below would otherwise be the first thing
      // hydrate() ever sees on it, and its own (non-capturing) read would
      // freeze that bridge in as the "code default" forever on this replica.
      captureCodeEmbedder(ctx);
      if (!context.user) {
        throw new Error("Authentication required to set the embedding model.");
      }
      // Destructive: this drops a knowledge base's chunks table and triggers a
      // full re-embed. Same gate as the other destructive context mutations
      // in this file.
      if (!context.user.super_admin) {
        throw new Error(
          "You are not authorized to set the embedding model via API, user must be super admin.",
        );
      }

      const model = args.model?.trim() || null;
      const queue = args.queue?.trim() || null;

      // createChunksTable reads context.embedder.model for its dimensionality,
      // so the instance must already carry the TARGET model before the
      // rebuild. Clearing targets the code default (spec §3), not "no model",
      // so bridge to the code embedder in that case rather than leaving the
      // override on the instance. hydrate() inside changeContextEmbedder
      // re-derives it from the persisted value afterwards.
      const previous = ctx.embedder;
      const codeEmbedder = codeEmbedderFor(ctx);
      if (model) ctx.embedder = { model, queue: previous?.queue };
      else if (codeEmbedder) ctx.embedder = codeEmbedder;

      try {
        const result = await changeContextEmbedder(ctx, model, queue, {
          currentDimensionality: currentChunksDimensionality,
          modelInfo: getEmbeddingModelInfo,
          chunksTableExists: (c) => c.chunksTableExists(),
          dropChunksTable: async (c) => {
            const { db } = await postgresClient();
            await db.schema.dropTableIfExists(getChunksTableName(c.id));
            // The fitted map describes the vectors that just went away.
            await dropProjection(db, c.id);
          },
          // Deliberately NOT c.createChunksTable() on its own. Two admins
          // changing the same context interleave as drop/drop/create/create,
          // and the second plain createTable throws "already exists" after the
          // first has already rebuilt it. ExuluContext.createChunksTable has
          // other callers that want the plain behaviour, so the idempotence
          // lives here. Do not "simplify" this back to a bare call.
          createChunksTable: async (c) => {
            // Also drop the projection here, not only in the two destructive
            // deps: a context whose chunks table was dropped before the map
            // shipped still carries a row describing vectors that no longer
            // exist, and this is the one dep that path reaches. Idempotent.
            const { db } = await postgresClient();
            await dropProjection(db, c.id);
            if (await c.chunksTableExists()) return;
            await c.createChunksTable();
          },
          deleteAllChunks: async (c) => {
            const { db } = await postgresClient();
            await db.from(getChunksTableName(c.id)).delete();
            // Same width, different model: the re-embedded vectors occupy a
            // different space, so this map is as stale as a dropped table's.
            await dropProjection(db, c.id);
          },
          persist: async (id, m, q) =>
            m ? setEmbedderSetting(id, m, q) : clearEmbedderSetting(id),
          hydrate: (cs) => hydrateContextEmbedders(cs),
          queueRegeneration: (c) => c.embeddings.generate.all(config),
          codeModel: (c) => codeEmbedderFor(c)?.model ?? null,
          itemCount: async (c) => {
            const { db } = await postgresClient();
            const [row] = await db.from(getTableName(c.id)).count({ count: "*" });
            return Number(row?.count ?? 0);
          },
          willEmbedOnQueue: (c) => willEmbedOnQueue(c, queue),
        });
        return {
          info: await contextEmbedderInfoFor(ctx),
          rebuild: result.case,
          itemsQueued: result.items,
        };
      } catch (err) {
        // The rebuild failed; put the instance back so this replica keeps
        // serving on the previous embedder (the setting was never persisted).
        ctx.embedder = previous;
        throw err;
      }
    };

    mutations[`${tableNameSingular}ExtractEntities`] = async (_, args, context) => {
      const ctx = contexts.find((c) => c.id === table.id);
      if (!ctx) {
        throw new Error(`Context ${table.id} not found.`);
      }
      if (!context.user) {
        throw new Error("Authentication required to extract entities.");
      }
      if (!args.item) {
        throw new Error("Item id is required.");
      }
      return await ctx.entityLayer.extractItem(args.item);
    };

    mutations[`${tableNameSingular}DetachEntities`] = async (_, args, context) => {
      const ctx = contexts.find((c) => c.id === table.id);
      if (!ctx) {
        throw new Error(`Context ${table.id} not found.`);
      }
      if (!context.user) {
        throw new Error("Authentication required to detach entities.");
      }
      if (!args.item) {
        throw new Error("Item id is required.");
      }
      return await ctx.entityLayer.detachItem(args.item);
    };

    if (table.RBAC) {
      mutations[`${tableNamePlural}BulkUpdateRBAC`] = async (_, args, context) => {
        const { db } = context;
        const { ids, rights_mode, RBAC } = args;

        if (!Array.isArray(ids) || ids.length === 0) {
          throw new Error("ids is required and must be a non-empty array.");
        }
        if (!VALID_RIGHTS_MODES.includes(rights_mode)) {
          throw new Error(
            `Invalid rights_mode "${rights_mode}" — expected one of: ${VALID_RIGHTS_MODES.join(", ")}`,
          );
        }

        // Atomic: reject the whole batch if the user lacks write access to any
        // selected item. Validated BEFORE mutating anything.
        for (const id of ids) {
          await validateWriteAccess(id, context);
        }

        await db.transaction(async (trx) => {
          // 1. Set rights_mode on every selected item in one statement.
          //    Deliberately no postprocessUpdate(): a pure access change must
          //    never delete chunks or re-embed / re-run the processor.
          await trx(tableNamePlural)
            .whereIn("id", ids)
            .update({ rights_mode, updatedAt: new Date() });

          // 2. Overwrite the RBAC grants for each item (diff against existing).
          for (const id of ids) {
            const existingRbacRecords = await trx
              .from("rbac")
              .where({ entity: table.name.singular, target_resource_id: id })
              .select("*");
            await handleRBACUpdate(
              trx,
              table.name.singular,
              id,
              RBAC ?? {},
              existingRbacRecords,
            );
          }
        });

        return {
          message: `Access updated for ${ids.length} item${ids.length === 1 ? "" : "s"}.`,
          itemCount: ids.length,
        };
      };
    }
  }

  // Chat-list activity (spec: session-activity.ts). Registered on the
  // agent_sessions pass only, which is also how the resolver gets the table
  // definition applyAccessControl needs without importing core-schema here.
  if (table.name.plural === "agent_sessions") {
    mutations["setChatPinned"] = async (_, args, context) => {
      const { db } = await postgresClient();
      return setChatPinned({ db, table, user: context?.user }, args.id, args.pinned);
    };
    mutations["agentSessionMarkSeen"] = async (_, args, context) => {
      const { db } = await postgresClient();
      return markSessionSeenForViewer({
        db,
        table,
        user: context?.user,
        id: args?.id,
      });
    };
  }

  // An API key the backend generates and hashes itself, returned in plaintext
  // exactly once (mutations/create-api-key.ts). Everything about who may
  // issue it and what it may do is decided by usersCreateOne, which this
  // delegates to: the issuer rules for non-super-admins, unchanged.
  const createUser = mutations[`${tableNamePlural}CreateOne`];
  if (tableNamePlural === "users" && createUser) {
    mutations["apiKeysCreateOne"] = async (_, args, context, info) => {
      if (!context?.user) {
        throw new Error("Authentication required to create an API key.");
      }
      const { name, ...grants } = args?.input ?? {};
      if (context.user.super_admin === true) {
        assertPlatformKeyGrants(grants);
      }
      const credentials = await newApiKeyCredentials(name, SALT_ROUNDS);
      const created = await createUser(
        _,
        {
          input: {
            ...grants,
            type: "api",
            firstname: credentials.name,
            apikey: credentials.stored,
            email: credentials.email,
          },
        },
        context,
        info,
      );
      return { item: created.item, key: credentials.key };
    };
  }

  // Global mutation, registered the same way as the global queries in
  // src/graphql/schemas/index.ts (litellmCatalog etc.): unrelated to `table`,
  // so this assignment simply repeats identically on every per-table call of
  // createMutations rather than needing special-casing to run once.
  //
  // Gated exactly like the destructive context mutations above
  // (xSetEmbedder, xProcessItem(s)): the Transcripts settings link sits in a
  // menu every user sees, so the UI-level check is not the protection — this
  // server-side super_admin gate is.
  mutations["setTranscriptsSettings"] = async (_, args, context) => {
    if (!context.user) {
      throw new Error("Authentication required to change the Transcripts settings.");
    }
    if (!context.user.super_admin) {
      throw new Error("Only a super admin can change the Transcripts settings.");
    }
    await saveTranscriptsSettings(parseSettingsInput(args.input));
    return buildTranscriptsSettingsInfo();
  };

  mutations["setSessionOptimizationSettings"] = async (_, args, context) => {
    if (!context.user) {
      throw new Error("Authentication required to change the session optimization settings.");
    }
    if (!context.user.super_admin) {
      throw new Error("Only a super admin can change the session optimization settings.");
    }
    if (!sessionOptimizationLicensed()) {
      throw new Error(
        "Session optimization requires an enterprise licence that includes the session-optimization feature.",
      );
    }
    await saveInstanceSetting(parseSessionOptimizationInput(args.input));
    return buildSessionOptimizationInfo();
  };

  // Tables that reserve their generic writes for super admins (core-schema
  // `apiWrites: "super_admin"`). validateWriteAccess lets any logged-in user
  // edit a rights_mode "public" row, which is right for context items and
  // wrong here: for shared_artifacts, "public" is the sentinel for
  // public/password shares, whose own REST routes decide who may change
  // them; for context_folders there is no dedicated route at all — admins
  // manage folders only through this same generic mutation, just gated to
  // super admins. So the message states the actual contract (super-admin-only
  // through this API) rather than assuming a sibling route exists.
  if (table.apiWrites === "super_admin") {
    for (const key of [
      `${tableNamePlural}CreateOne`,
      `${tableNamePlural}CopyOneById`,
      `${tableNamePlural}UpdateOne`,
      `${tableNamePlural}UpdateOneById`,
      `${tableNamePlural}RemoveOneById`,
      `${tableNamePlural}RemoveOne`,
      `${tableNamePlural}BulkUpdateRBAC`,
    ]) {
      const inner = (mutations as Record<string, any>)[key];
      if (!inner) continue;
      (mutations as Record<string, any>)[key] = async (parent: any, args: any, context: any, info: any) => {
        if (context?.user?.super_admin !== true) {
          throw new Error(`${table.name.plural} rows may only be changed by super admins through this API.`);
        }
        return inner(parent, args, context, info);
      };
    }
  }

  // Server-owned columns (skills.request_approvals) are written by the review code only:
  // whatever a client sends for them is dropped before the generated resolver runs.
  const serverOwned = SERVER_OWNED_FIELDS[tableNamePlural] ?? [];
  if (serverOwned.length > 0) {
    for (const key of [`${tableNamePlural}CreateOne`, `${tableNamePlural}UpdateOne`, `${tableNamePlural}UpdateOneById`]) {
      const inner = (mutations as Record<string, any>)[key];
      if (!inner) continue;
      (mutations as Record<string, any>)[key] = async (parent: any, args: any, context: any, info: any) => {
        const input = args?.input && typeof args.input === "object" ? { ...args.input } : args?.input;
        if (input) for (const field of serverOwned) delete input[field];
        return inner(parent, { ...args, input }, context, info);
      };
    }
  }

  // platform_configurations rows under a protected key (PROTECTED_CONFIG_KEYS) change only
  // by a super admin. Judged on the row as stored AND on the key the write would leave,
  // so a rename can neither leave a protected key nor move another row into one.
  if (tableNamePlural === "platform_configurations") {
    const refuse = () => {
      throw new Error("This setting can only be changed by super admins.");
    };
    /** Keys of every row a write can reach: by id, or ALL rows the filter matches (no filter = every row). */
    const rowKeys = async (context: any, args: any): Promise<unknown[]> => {
      const { db } = context;
      if (args?.id !== undefined && args?.id !== null) {
        const row = await db.from(tableNamePlural).where({ id: args.id }).first();
        return [row?.config_key];
      }
      const rows = await applyFilters(db.from(tableNamePlural).select("config_key"), args?.where ?? [], table);
      return (rows ?? []).map((r: any) => r?.config_key);
    };
    for (const key of [
      `${tableNamePlural}CreateOne`,
      `${tableNamePlural}CopyOneById`,
      `${tableNamePlural}UpdateOne`,
      `${tableNamePlural}UpdateOneById`,
      `${tableNamePlural}RemoveOneById`,
      `${tableNamePlural}RemoveOne`,
    ]) {
      const inner = (mutations as Record<string, any>)[key];
      if (!inner) continue;
      (mutations as Record<string, any>)[key] = async (parent: any, args: any, context: any, info: any) => {
        if (context?.user?.super_admin !== true) {
          if (isProtectedConfigKey(args?.input?.config_key)) refuse();
          // A create has no stored row to judge: the input key above and the upsert check below are its guard.
          if (!key.endsWith("CreateOne") && (await rowKeys(context, args)).some(isProtectedConfigKey)) refuse();
          // An upsert lands on the row named by id or by key.
          if (key.endsWith("CreateOne") && args?.upsert) {
            const { db } = context;
            const byId = args.input?.id ? await db.from(tableNamePlural).where({ id: args.input.id }).first() : undefined;
            const byKey = args.input?.config_key
              ? await db.from(tableNamePlural).where({ config_key: args.input.config_key }).first()
              : undefined;
            if (isProtectedConfigKey(byId?.config_key) || isProtectedConfigKey(byKey?.config_key)) refuse();
          }
        }
        return inner(parent, args, context, info);
      };
    }
  }

  // The roles table is the rights matrix every other check reads
  // (role.agents, role.users, role.api, ...). It is neither an RBAC table nor
  // in validateWriteAccess's entity-type list, so without this wrapper any
  // logged-in user could rewrite their own role. `users: "write"` is the
  // right that already lets someone assign roles to users, so it is also the
  // right to define them.
  if (table.name.plural === "roles") {
    for (const key of [
      "rolesCreateOne",
      "rolesCopyOneById",
      "rolesUpdateOne",
      "rolesUpdateOneById",
      "rolesRemoveOneById",
      "rolesRemoveOne",
    ]) {
      const inner = (mutations as Record<string, any>)[key];
      if (!inner) continue;
      (mutations as Record<string, any>)[key] = async (parent: any, args: any, context: any, info: any) => {
        const user = context?.user;
        if (user?.super_admin !== true && user?.role?.users !== "write") {
          throw new Error("Only super admins or users with users write access can change roles.");
        }
        return inner(parent, args, context, info);
      };
    }
  }

  return mutations;
}
