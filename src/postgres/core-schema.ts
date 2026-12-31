import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import {
  feedbackSchema,
  claimChecksSchema,
  rolesSchema,
  teamsSchema,
  statisticsSchema,
  testCasesSchema,
  evalSetsSchema,
  jobResultsSchema,
  evalRunsSchema,
  rbacSchema,
  workflowTemplatesSchema,
  workflowTriggersSchema,
  agentChannelsSchema,
  channelLinksSchema
} from "@EE/schemas"
import { checkLicense } from "@EE/entitlements";

const agentMessagesSchema: ExuluTableDefinition = {
  type: "agent_messages",
  name: {
    plural: "agent_messages",
    singular: "agent_message",
  },
  fields: [
    {
      name: "content",
      type: "text",
    },
    {
      name: "title",
      type: "text",
    },
    {
      name: "user",
      type: "number",
    },
    {
      name: "message_id",
      type: "text",
      index: true,
      unique: true,
    },
    {
      name: "session",
      type: "text",
    },
    {
      name: "model",
      type: "text",
    },
  ],
};

const agentSessionsSchema: ExuluTableDefinition = {
  type: "agent_sessions",
  name: {
    plural: "agent_sessions",
    singular: "agent_session",
  },
  RBAC: true,
  fields: [
    {
      name: "agent",
      type: "uuid",
    },
    {
      name: "user", // next auth stores users with id type SERIAL, so we need to use number
      type: "number",
    },
    {
      name: "role",
      type: "uuid",
    },
    {
      name: "session_items", // array of items as global ids ('<context_id>/<item_id>')
      type: "json",
    },
    {
      name: "title",
      type: "text",
    },
    {
      name: "project",
      type: "uuid",
      required: false,
    },
    {
      name: "metadata",
      type: "json",
    },
    {
      // The routine/workflow (workflow_template) this session is a run of.
      // Null for regular user chats; chat history filters run = null so
      // routine-run sessions do not appear there. Populated by createRunSession.
      name: "run",
      type: "uuid",
      required: false,
    },
    {
      name: "currenttask",
      type: "text",
      required: false,
    },
    // Chat-list activity (see src/exulu/session-activity.ts). All three stay
    // NULL on existing rows, so no historical conversation starts out looking
    // unread.
    {
      // Non-null while a turn is producing an answer.
      name: "generating_since",
      type: "date",
      required: false,
    },
    {
      // True only when the last saved turn needs a tool decision.
      name: "waiting_for_approval",
      type: "boolean",
      required: false,
    },
    {
      // When the most recent answer finished.
      name: "last_answer_at",
      type: "date",
      required: false,
    },
    {
      // When someone last had the session open. last_answer_at later than
      // this is an answer nobody has read.
      name: "last_seen_at",
      type: "date",
      required: false,
    },
  ],
};

const skillsSchema: ExuluTableDefinition = {
  type: "skills",
  name: {
    plural: "skills",
    singular: "skill",
  },
  RBAC: true,
  fields: [
    {
      name: "name",
      type: "text",
      index: true,
      unique: true,
    },
    {
      name: "description",
      type: "text",
    },
    {
      name: "s3folder",
      type: "text",
    },
    {
      name: "tags",
      type: "json",
    },
    {
      name: "usage_count",
      type: "number",
      default: 0,
    },
    {
      name: "favorite_count",
      type: "number",
      default: 0,
    },
    {
      name: "history",
      type: "json",
    },
    {
      name: "current_version",
      type: "number",
      default: 1,
    },
    {
      name: "request_approvals",
      type: "json",
    },
  ]
}

const variablesSchema: ExuluTableDefinition = {
  type: "variables",
  name: {
    plural: "variables",
    singular: "variable",
  },
  fields: [
    {
      name: "name",
      type: "text",
      index: true,
      unique: true,
    },
    {
      name: "value",
      type: "longText",
    },
    {
      name: "encrypted",
      type: "boolean",
      default: false,
    },
    {
      name: "allow_skill_access",
      type: "boolean",
      default: false,
    },
  ],
};

const projectsSchema: ExuluTableDefinition = {
  type: "projects",
  name: {
    plural: "projects",
    singular: "project",
  },
  RBAC: true,
  fields: [
    {
      name: "name",
      type: "text",
      required: true,
    },
    {
      name: "description",
      type: "text",
    },
    {
      name: "image",
      type: "text",
    },
    {
      name: "project_items", // array of items as global ids ('<context_id>/<item_id>')
      type: "json",
    },
    {
      name: "custom_instructions",
      type: "longText",
    },
  ],
};

const agentsSchema: ExuluTableDefinition = {
  type: "agents",
  name: {
    plural: "agents",
    singular: "agent",
  },
  RBAC: true,
  fields: [
    {
      name: "name",
      type: "text",
    },
    {
      name: "image",
      type: "text",
    },

    {
      name: "defaultagent",
      type: "boolean",
    },
    {
      name: "category",
      type: "text",
    },
    {
      name: "feedback",
      type: "boolean"
    },
    {
      name: "suggestions_enabled",
      type: "boolean",
      default: false,
    },
    {
      name: "description",
      type: "text",
    },
    {
      name: "welcomemessage",
      type: "text",
    },
    {
      // The welcome message in further languages: { "<locale>": "<text>" },
      // e.g. { "de": "Hallo …" }. `welcomemessage` stays the default (English,
      // and any language without an entry). Read through welcomeTranslations()
      // in public-agents.ts. Auto-ALTERed on boot.
      name: "welcomemessage_translations",
      type: "json",
    },
    {
      // Starter questions a chat surface offers before a conversation begins:
      // { "default": ["…"], "<locale>": ["…"] }, e.g. { "de": ["…", "…"] }.
      // `default` covers every language without a list of its own. Written in
      // the agent editor, read by embedded chats through an Agents API key
      // (agents-key-guard.ts). Auto-ALTERed on boot.
      name: "examples",
      type: "json",
    },
    {
      name: "instructions",
      type: "text",
    },
    {
      name: "memory",
      type: "text", // allows selecting a exulu context as native memory for the agent
    },
    {
      name: "memory_config",
      type: "json", // MemoryConfig (src/exulu/memory/config.ts); null = defaults
    },
    {
      name: "session_optimization",
      type: "json", // AgentSetting (ee/session-optimization/resolve.ts); null = follow the instance setting
    },
    {
      name: "model",
      type: "text",
    },
    {
      name: "active",
      type: "boolean",
      default: false,
    },
    {
      name: "tools",
      type: "json",
    },
    {
      name: "skills",
      type: "json",
    },
    {
      name: "animation_idle",
      type: "text",
    },
    {
      name: "animation_responding",
      type: "text",
    },
    {
      name: "sandbox_enabled",
      type: "boolean",
      default: false,
    },
    {
      // Per-turn budget for ALL tool steps on one chat message (bash, files,
      // knowledge search, integrations). 0/null = platform default
      // (DEFAULT_MAX_STEPS in resolve-max-steps.ts). Auto-ALTERed on boot.
      name: "max_tool_steps",
      type: "number",
    },
    {
      // Thinking budget of the answer model, forwarded as LiteLLM's
      // reasoning_effort ("none" | "disable" | "minimal" | "low" | "medium" |
      // "high"). null = provider default. See resolve-reasoning-effort.ts.
      // Auto-ALTERed on boot.
      name: "reasoning_effort",
      type: "text",
    },
    {
      // Language the agent answers in. null/"off" = nothing is added to the
      // prompt; "auto" = the language of the user's message; a locale ("en")
      // = always that language. See response-language.ts. Auto-ALTERed on boot.
      name: "response_language",
      type: "text",
    },
    {
      name: "guest_access",
      type: "boolean",
      default: false,
    },
    {
      name: "guest_auth_mode",
      type: "text",
      default: "regular", // 'public' | 'password' | 'regular' (= login)
    },
    {
      // bcrypt hash (hashSharePassword); NEVER exposed via GraphQL/REST —
      // see sanitizeRequestedFields + createExuluContextsTypeDefs filtering.
      name: "guest_password_hash",
      type: "text",
      required: false,
      hidden: true,
    },
    {
      // S3 key of the custom login-page image shown on the public auth page.
      name: "guest_cover_image",
      type: "text",
      required: false,
    },
  ],
};

const modelsSchema: ExuluTableDefinition = {
  type: "models",
  name: {
    plural: "models",
    singular: "model",
  },
  RBAC: true,
  fields: [
    {
      name: "name",
      type: "text",
      required: true,
    },
    {
      name: "description",
      type: "text",
    },
    {
      name: "provider",
      type: "text",
      required: true,
    },
    {
      name: "authvariable",
      type: "text",
    },
    {
      name: "active",
      type: "boolean",
      default: true,
    },
    {
      name: "requests_per_window",
      type: "number",
    },
    {
      name: "window_seconds",
      type: "number",
    },
    {
      name: "token_budget",
      type: "number",
    },
    {
      name: "cost_budget_usd",
      type: "number",
    },
    {
      name: "budget_window",
      type: "text",
    },
  ],
};

const usersSchema: ExuluTableDefinition = {
  type: "users",
  name: {
    plural: "users",
    singular: "user",
  },
  fields: [
    {
      name: "id",
      type: "number",
      index: true,
    },
    {
      name: "favourite_agents",
      type: "json",
    },
    {
      name: "favourite_projects",
      type: "json",
    },
    {
      // Knowledge V2 (KB-1): favourited knowledge sources + items. JSON arrays
      // of ids, mirroring favourite_projects. Auto-added to existing DBs by
      // the init-exulu-db column sync. Read via userById, written via
      // usersUpdateOne.
      name: "favourite_contexts",
      type: "json",
    },
    {
      name: "favourite_items",
      type: "json",
    },
    {
      // Artifacts (2026-10): the shared artifacts a user starred, as a JSON
      // array of share names — mirrors favourite_projects. Auto-added to
      // existing DBs by the init-exulu-db column sync; read via userById,
      // written via usersUpdateOne.
      name: "favourite_artifacts",
      type: "json",
    },
    {
      // Knowledge: per-user "recently viewed" data items. Ordered JSON array
      // of global item ids ("<contextId>/<itemId>"), most-recent first, capped
      // client-side. Auto-added to existing DBs by the init-exulu-db column
      // sync; read via userById, written via usersUpdateOne (mirrors
      // favourite_items).
      name: "recently_viewed_items",
      type: "json",
    },
    {
      name: "firstname",
      type: "text",
    },
    {
      name: "name",
      type: "text",
    },
    {
      name: "lastname",
      type: "text",
    },
    {
      name: "email",
      type: "text",
      index: true,
    },
    {
      name: "temporary_token",
      type: "text",
      hidden: true,
    },
    {
      name: "type",
      type: "text",
      index: true,
    },
    {
      name: "profile_image",
      type: "text",
    },
    {
      name: "super_admin",
      type: "boolean",
      default: false,
    },
    {
      name: "status",
      type: "text",
    },
    {
      name: "emailVerified",
      type: "text",
    },
    {
      name: "apikey",
      type: "text",
      hidden: true,
    },
    {
      name: "scope_mode",
      type: "text",
      default: "admin",
    },
    {
      name: "agent_ids",
      type: "json",
    },
    {
      name: "last_used",
      type: "date",
    },
    {
      name: "tokens_valid_after",
      type: "date",
    },
    {
      name: "password",
      type: "text",
      hidden: true,
    },
    {
      name: "anthropic_token",
      type: "text",
      hidden: true,
    },
    {
      name: "personal_system_prompt",
      type: "longText",
    },
    {
      name: "role",
      type: "uuid",
    },
    {
      name: "team",
      type: "uuid",
    },
    {
      // Optional attribution target for API keys (type "api"): tags requests
      // triggered by the key with project_id_ for LiteLLM cost attribution.
      name: "project",
      type: "uuid",
    },
    // ── Lead capture (see lead-capture spec §5) ─────────────────────────────
    // Consent must be *provable* under Art. 7(1) GDPR: who agreed, when, and
    // to which wording. Hence a timestamp per consent and a version string
    // pointing at the exact text that was shown.
    {
      // Current state of the optional marketing consent.
      name: "marketing_consent",
      type: "boolean",
      default: false,
    },
    {
      // When marketing consent was GIVEN.
      name: "marketing_consent_at",
      type: "date",
    },
    {
      // When marketing consent was WITHDRAWN. Deliberately a separate column:
      // overwriting marketing_consent_at on withdrawal would destroy the grant
      // time, and with it the ability to prove the order of events if someone
      // later claims they were mailed after withdrawing.
      name: "marketing_consent_withdrawn_at",
      type: "date",
    },
    {
      // When the mandatory storage/processing consent was given.
      name: "processing_consent_at",
      type: "date",
    },
    {
      // When the user asked for erasure (Art. 17). The row survives so the
      // one-month deadline stays queryable even if the notification mail fails.
      name: "erasure_requested_at",
      type: "date",
    },
    {
      // Where the lead came from, e.g. "eu-ai-act-bot".
      name: "signup_source",
      type: "text",
    },
    {
      // Version of the consent wording that was actually displayed, e.g.
      // "2026-08-18". The wording itself lives in the frontend repo under
      // version control; this column points at it.
      name: "consent_version",
      type: "text",
    },
  ],
};

const platformConfigurationsSchema: ExuluTableDefinition = {
  type: "platform_configurations",
  RBAC: true,
  name: {
    plural: "platform_configurations",
    singular: "platform_configuration",
  },
  fields: [
    {
      name: "config_key",
      type: "text",
      required: true,
      unique: true,
      index: true,
    },
    {
      name: "config_value",
      type: "json",
      required: true,
    },
    {
      name: "description",
      type: "text",
    },
  ],
};

const entityTypeSettingsSchema: ExuluTableDefinition = {
  type: "entity_type_settings",
  name: {
    plural: "entity_type_settings",
    singular: "entity_type_setting",
  },
  RBAC: false,
  fields: [
    {
      name: "context",
      type: "text", // id of the ExuluContext class
    },
    {
      name: "name",
      type: "text", // entity type name, e.g. "Person"
    },
    {
      name: "description",
      type: "text", // extraction guidance for this type
    },
    {
      name: "active",
      type: "boolean",
      default: true,
    },
    {
      // "active" = a configured type (used in extraction); "suggested" = a type
      // the extractor proposed (active:false) awaiting promotion on the UI.
      name: "status",
      type: "text",
      default: "active",
    },
  ],
};

const promptLibrarySchema: ExuluTableDefinition = {
  type: "prompt_library",
  name: {
    plural: "prompt_library",
    singular: "prompt_library_item",
  },
  RBAC: true,
  fields: [
    {
      name: "name",
      type: "text",
      required: true,
    },
    {
      name: "description",
      type: "text",
    },
    {
      name: "content",
      type: "longText",
      required: true,
    },
    {
      name: "tags",
      type: "json",
    },
    {
      name: "usage_count",
      type: "number",
      default: 0,
    },
    {
      name: "favorite_count",
      type: "number",
      default: 0,
    },
    {
      name: "assigned_agents",
      type: "json",
    },
    {
      name: "history",
      type: "json",
    }
  ],
};

const promptFavoritesSchema: ExuluTableDefinition = {
  type: "prompt_favorites",
  name: {
    plural: "prompt_favorites",
    singular: "prompt_favorite",
  },
  fields: [
    {
      name: "user_id",
      type: "number",
      required: true,
      index: true,
    },
    {
      name: "prompt_id",
      type: "uuid",
      required: true,
      index: true,
    },
  ],
};

/**
 * Memory usage (agent memory redesign, sub-project 3a): one row per memory
 * recalled into an answer. Ids and timestamps only — never content. Counts
 * are derived by query; the unique (message_id, memory_id) index makes the
 * writer idempotent. Indexes are created in init-exulu-db.ts (the schema's
 * `index` flag is informational only).
 */
const memoryUsagesSchema: ExuluTableDefinition = {
  type: "memory_usages",
  name: {
    plural: "memory_usages",
    singular: "memory_usage",
  },
  fields: [
    { name: "memory_id", type: "uuid", required: true, index: true },
    { name: "context", type: "text", required: true, index: true },
    { name: "agent", type: "text", required: true },
    { name: "session", type: "text" },
    { name: "message_id", type: "text", required: true },
    { name: "user", type: "number" },
    { name: "guest", type: "boolean", default: false },
  ],
};

/**
 * Memory conflicts (sub-project 3b): one row per detected group (near-duplicates
 * or a contradiction) and the decision taken on it. `key` makes the scan's
 * upsert idempotent; `members` holds the sorted memory ids (2–6).
 */
const memoryConflictsSchema: ExuluTableDefinition = {
  type: "memory_conflicts",
  name: { plural: "memory_conflicts", singular: "memory_conflict" },
  fields: [
    { name: "context", type: "text", required: true, index: true },
    { name: "kind", type: "text", required: true },
    { name: "key", type: "text", required: true, unique: true },
    { name: "members", type: "json", required: true },
    { name: "similarity", type: "number", required: true },
    { name: "reason", type: "text" },
    { name: "status", type: "text", required: true, default: "open" },
    { name: "resolution", type: "text" },
    { name: "resolved_by", type: "number" },
    { name: "resolved_at", type: "date" },
    { name: "merged_into", type: "uuid" },
    { name: "scanned_at", type: "date", required: true },
  ],
};

/** Judged pairs, so a rescan never asks the model twice about the same two memories. */
const memoryJudgementsSchema: ExuluTableDefinition = {
  type: "memory_judgements",
  name: { plural: "memory_judgements", singular: "memory_judgement" },
  fields: [
    { name: "context", type: "text", required: true, index: true },
    { name: "key", type: "text", required: true, unique: true },
    { name: "verdict", type: "text", required: true },
    { name: "reason", type: "text" },
    { name: "judged_at", type: "date", required: true },
  ],
};

/**
 * One row per memory base: the last conflict scan and what it found. A clean
 * scan leaves no open group, so this marker is the only way the page can tell
 * "never scanned" from "scanned, nothing found".
 */
const memoryConflictScansSchema: ExuluTableDefinition = {
  type: "memory_conflict_scans",
  name: { plural: "memory_conflict_scans", singular: "memory_conflict_scan" },
  fields: [
    { name: "context", type: "text", required: true, unique: true },
    { name: "scanned_at", type: "date", required: true },
    { name: "open", type: "number" },
    { name: "judged", type: "number" },
    { name: "unjudged", type: "number" },
    { name: "skipped", type: "number" },
  ],
};

/**
 * Vector map (sub-project 3c-1): one fitted projection per context — the mean,
 * the linear reduction and the learned map that turn an embedding into a point
 * in three dimensions. Read once per process and cached; measured at ~1.6 MB of
 * JSON for a 1536-dimension model at 50 components, because every float
 * serialises as a full double.
 */
const contextProjectionsSchema: ExuluTableDefinition = {
  type: "context_projections",
  name: { plural: "context_projections", singular: "context_projection" },
  fields: [
    { name: "context", type: "text", required: true, unique: true, index: true },
    { name: "dims", type: "number", required: true },
    { name: "components", type: "number", required: true },
    { name: "mean", type: "json", required: true },
    { name: "basis", type: "json", required: true },
    { name: "map", type: "json", required: true },
    { name: "intercept", type: "json", required: true },
    { name: "method", type: "text", required: true },
    { name: "version", type: "number", required: true },
    { name: "sample_size", type: "number" },
    { name: "population", type: "number" },
    { name: "residual", type: "number" },
    { name: "fitted_at", type: "date", required: true },
  ],
};

/**
 * One row per topic per context (3c-2). Replaced wholesale on every fit, so a
 * context's rows always describe one layout. Not RBAC-scoped: a topic count
 * describes the base, not the reader's slice of it.
 */
const contextMapTopicsSchema: ExuluTableDefinition = {
  type: "context_map_topics",
  name: { plural: "context_map_topics", singular: "context_map_topic" },
  fields: [
    { name: "context", type: "text", required: true, index: true },
    { name: "topic_index", type: "number", required: true },
    { name: "label", type: "text", required: true },
    { name: "count", type: "number", required: true },
    { name: "x", type: "number", required: true },
    { name: "y", type: "number", required: true },
    { name: "z", type: "number", required: true },
    { name: "version", type: "number", required: true },
    { name: "fitted_at", type: "date", required: true },
  ],
};

const transcriptionJobsSchema: ExuluTableDefinition = {
  type: "transcription_jobs",
  name: {
    plural: "transcription_jobs",
    singular: "transcription_job",
  },
  RBAC: true,
  fields: [
    { name: "audio", type: "file" },
    { name: "title", type: "text" },
    { name: "status", type: "text", index: true },
    { name: "whisper_job_id", type: "text" },
    { name: "raw_segments", type: "json" },
    { name: "speakers", type: "json" },
    { name: "language", type: "text" },
    { name: "duration_seconds", type: "number" },
    { name: "project_id", type: "uuid", required: false },
    { name: "target_rights_mode", type: "text", default: "private" },
    { name: "target_rbac_users", type: "json" },
    { name: "target_rbac_roles", type: "json" },
    { name: "saved_item_id", type: "uuid", required: false },
    // Review is independent of publication: a transcript can be signed off
    // without entering the knowledge base. `saved_item_id` still answers
    // "published?"; this answers "reviewed?" (and when).
    { name: "reviewed_at", type: "date", required: false },
    { name: "error", type: "text" },
    // Recall.ai meeting-bot fields. source discriminates the pipeline: whisper
    // rows are driven by the polling loop, recall rows by webhooks.
    // Design doc: docs/superpowers/specs/2026-06-19-recall-meeting-recording-design.md
    { name: "source", type: "text", default: "whisper", index: true },
    { name: "meeting_url", type: "text" },
    { name: "recall_bot_id", type: "text", index: true },
    { name: "recall_recording_id", type: "text", index: true },
    { name: "recall_transcript_id", type: "text", index: true },
    { name: "bot_status", type: "text" },
    { name: "join_at", type: "date" },
    // Selected per-meeting post-processing: [{ prompt_id, agent_id }].
    { name: "post_processing_prompts", type: "json" },
    // Results: [{ prompt_id, agent_id, prompt_name, status, output, error, ran_at }].
    { name: "post_processing_outputs", type: "json" },
    // Permanent local copy of the meeting's mixed MP4, downloaded from Recall
    // when RECALL_STORE_VIDEO_LOCALLY=true. Null when that flag is off (the
    // video then stays reachable only via ExuluRecall.getRecordingVideoUrl,
    // for as long as Recall itself retains it) or for Whisper upload jobs.
    { name: "video", type: "file" },
    // Live (browser-microphone) recordings — spec
    // docs/superpowers/specs/2026-09-23-live-recording-transcription-design.md §2.
    // chunk_count is the NEXT expected chunk seq; the chunk route appends with
    // a compare-and-swap on it, so retries and duplicates can never double-append.
    { name: "chunk_count", type: "number", default: 0 },
    // Heartbeat of the last accepted chunk; shown in the queue row.
    { name: "last_chunk_at", type: "date" },
    // User corrections to the transcript text. raw_segments stays the
    // untouched engine output so a correction can always be reset and
    // diarization can be re-run (spec 2026-09-29 §2.2).
    { name: "corrected_segments", type: "json" },
  ],
};

const imageGenerationsSchema: ExuluTableDefinition = {
  type: "image_generations",
  name: {
    plural: "image_generations",
    singular: "image_generation",
  },
  // Access is gated by the parent agent_sessions RBAC — rows have no
  // independent visibility, so no row-level RBAC fields are needed here.
  RBAC: false,
  fields: [
    { name: "session_id", type: "uuid", required: true, index: true },
    { name: "tool_call_id", type: "text", required: true, index: true },
    { name: "user_id", type: "number", required: true, index: true },
    { name: "operation", type: "text", required: true }, // 'generate' | 'edit'
    { name: "model", type: "text", required: true },
    { name: "prompt", type: "longText", required: true },
    { name: "applied_style_id", type: "uuid", required: false },
    { name: "applied_style_markdown", type: "longText", required: false },
    { name: "size", type: "text", required: false },
    { name: "quality", type: "text", required: false },
    { name: "n", type: "number", default: 1 },
    { name: "reference_image_keys", type: "json", required: false },
    { name: "mask_image_key", type: "text", required: false },
    { name: "image_keys", type: "json", required: true },
    { name: "revised_prompts", type: "json", required: false },
    { name: "selected", type: "boolean", default: false },
    { name: "error", type: "text", required: false },
  ],
};

export function userCredentialsSchema(): string {
    return `
CREATE TABLE IF NOT EXISTS user_credentials (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    provider text NOT NULL,
    user_id text NOT NULL,
    auth_type text NOT NULL CHECK (auth_type IN ('oauth', 'user_credentials')),
    data text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (provider, user_id)
);
`;
}

/** Remote MCP servers each person signs in to with their own account (tokens live in user_credentials as `connector:<id>`). */
export function connectorsSchema(): string {
    return `
CREATE TABLE IF NOT EXISTS connectors (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL UNIQUE,
    description text,
    url text NOT NULL,
    sign_in jsonb,
    client_id text,
    client_secret_variable text,
    pending_hosts jsonb NOT NULL DEFAULT '[]'::jsonb,
    tools jsonb NOT NULL DEFAULT '{}'::jsonb,
    snapshot jsonb,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
-- pending_hosts came after the table: a database that already has the table gets it here.
ALTER TABLE connectors ADD COLUMN IF NOT EXISTS pending_hosts jsonb NOT NULL DEFAULT '[]'::jsonb;
`;
}

const sharedArtifactsSchema: ExuluTableDefinition = {
  type: "shared_artifacts",
  name: {
    plural: "shared_artifacts",
    singular: "shared_artifact",
  },
  // RBAC drives the "regular" auth_mode: rights_mode + the rbac table scope
  // who may view. public/password modes ignore rights_mode.
  RBAC: true,
  // Generic GraphQL writes are super-admin only: public/password shares carry
  // rights_mode "public", which the generic write check reads as "anyone may
  // edit". Creators change their shares through PATCH /shared-artifacts/:name.
  apiWrites: "super_admin",
  fields: [
    { name: "name", type: "text", index: true, unique: true, required: true },
    { name: "s3key", type: "text", required: true },
    { name: "auth_mode", type: "text", default: "regular" },
    { name: "password_hash", type: "text", required: false, hidden: true }, // bcrypt; password mode only
    { name: "expires_at", type: "date", required: false }, // null = no expiry
    { name: "content_type", type: "text", required: false },
    // Admin/creator-assigned agent bindings for the artifact's panel (spec
    // 2026-11-04-artifact-agent-panel). Nullable json; read back as
    // AgentSlot[] (see shared-artifacts.ts), empty array when null.
    // Deliberately not cleared when the row leaves "regular" auth mode —
    // see planShareUpdate's docblock.
    //
    // hidden: true for the same reason password_hash two lines up is: the
    // generic GraphQL shared_artifacts query is read-open to every
    // authenticated user (apiWrites: "super_admin" only locks the generic
    // mutations), and a public/password share's rights_mode is forced to
    // the "public" sentinel, so without this flag agent_slots would leak
    // through that query for exactly the shares /panel's 404-masking exists
    // to protect. /settings and /panel are unaffected: both read row.agent_slots
    // straight off the knex row, not through the generated GraphQL field.
    { name: "agent_slots", type: "json", hidden: true },
    // Released for the public companion server. Only meaningful for
    // auth_mode "regular" (validateExternalAccess). Not reported by /meta.
    { name: "external_access", type: "boolean", default: false },
    // Artifact library (2026-12): how a share presents itself and is found in
    // the Artifacts screen. All optional, all additive — a database that never
    // ran init-db for them reads them as absent, and every reader coerces.
    //
    // Readable through the generic GraphQL list like `name` is (and therefore
    // by every signed-in user for public/password shares, see agent_slots
    // above): none of them carries more than the share's own label.
    { name: "title", type: "text", required: false }, // display name; UI falls back to `name`
    { name: "description", type: "text", required: false },
    { name: "tags", type: "json", required: false }, // string[], normalised by artifact-library.ts
    { name: "collection", type: "text", required: false }, // the ONE collection it sits in
    // Explicit kind; null = derive from the file. Today only "template": a file
    // a tool reads, which people replace rather than open.
    { name: "kind", type: "text", required: false },
    { name: "archived_at", type: "date", required: false }, // set = archived, never a delete
    { name: "last_opened_at", type: "date", required: false }, // content served to a viewer
    { name: "updated_by", type: "number", required: false }, // who last changed row or file
    // Hidden like agent_slots, and for its reason: `versions` holds object keys
    // of files that are no longer the share's content, `used_by` names tools,
    // `opens` is per-day usage. Served by /settings and /overview, which apply
    // their own checks.
    { name: "versions", type: "json", hidden: true }, // older files, newest first, see artifact-library.ts
    { name: "used_by", type: "json", hidden: true }, // tools that read it, recorded on read
    { name: "opens", type: "json", hidden: true }, // { "YYYY-MM-DD": count }, pruned on write
    // `grant_viewer_identity`, `identity_granted_by` and `identity_granted_at`
    // were here. The viewer-identity capability is no longer a per-row grant:
    // `auth_mode: "regular"` carries it, because such an artifact only renders
    // for a logged-in user who passes RBAC on this row, so handing that user
    // their own identity grants nothing they did not already have.
    //
    // addMissingFields only ever adds columns, so removing these three leaves
    // them orphaned on databases that already ran init-db. Dropping them is a
    // manual, per-environment step:
    //   alter table shared_artifacts
    //     drop column if exists grant_viewer_identity,
    //     drop column if exists identity_granted_by,
    //     drop column if exists identity_granted_at;
  ],
};

const contextPresetsSchema: ExuluTableDefinition = {
  type: "context_presets",
  name: {
    plural: "context_presets",
    singular: "context_preset",
  },
  RBAC: true,
  fields: [
    {
      name: "name",
      type: "text",
      required: true,
      index: true,
    },
    {
      name: "description",
      type: "text",
    },
    {
      name: "preset_items",
      type: "json",
      required: true,
    },
    {
      name: "tags",
      type: "json",
    },
    {
      name: "usage_count",
      type: "number",
      default: 0,
    },
    {
      name: "favorite_count",
      type: "number",
      default: 0,
    },
  ],
};

// UI-only grouping of knowledge contexts for the IMP's folder view (the
// contexts themselves are unchanged; a folder just lists their ids). Writes
// are admin-only, the same apiWrites pattern as shared_artifacts: any
// authenticated user may read the folder list, but only a super admin may
// create, rename, reorder, or delete a folder through the generic mutations.
const contextFoldersSchema: ExuluTableDefinition = {
  type: "context_folders",
  name: {
    plural: "context_folders",
    singular: "context_folder",
  },
  RBAC: false,
  apiWrites: "super_admin",
  fields: [
    {
      // `index: true` is advisory here, not a DB index: init-exulu-db.ts's
      // mapType call for core tables only forwards `unique`, never `index`,
      // to knex. Kept on the field because it documents intent (and other,
      // non-core-table callers of mapType do read it) and the schema test
      // asserts it, but creating this table does not add a Postgres index.
      name: "name",
      type: "text",
      required: true,
      index: true,
    },
    {
      name: "description",
      type: "text",
    },
    {
      name: "icon",
      type: "text",
    },
    {
      // `default: 0` is advisory here, not a DB default: map-types.ts's
      // json/number branches only call `.defaultTo(defaultValue)` when
      // defaultValue is truthy, and 0 is falsy, so no column default is ever
      // emitted for this field. New rows rely on the GraphQL input/resolver
      // defaulting sort_order, not a Postgres-level default.
      name: "sort_order",
      type: "number",
      default: 0,
    },
    {
      // Unlike sort_order's `0`, "[]" is a truthy string, so map-types.ts's
      // json branch does emit `.defaultTo("[]")`: a CreateOne that omits
      // context_ids stores an empty array instead of NULL. That matters
      // because the generated GraphQL output type is JSON! (non-null) —
      // without this default a bare NULL would break context_foldersPagination
      // for every reader, not just the row that omitted the field.
      name: "context_ids",
      type: "json",
      required: true,
      default: "[]",
    },
    { name: "parent_id", type: "uuid" },
  ],
};

export const addCoreFields = (schema: ExuluTableDefinition): ExuluTableDefinition => {
  // Schema generation can run repeatedly in one process. Never append
  // columns or file suffixes to the shared template.
  schema = { ...schema, fields: schema.fields.map((field) => ({ ...field })) };
  schema.fields.forEach((field) => {
    if (field.type === "file") {
      field.name = field.name + "_s3key";
    }
  });
  // todo only add these to items and chunks tables...
  schema.fields.push({
    name: "last_processed_at",
    type: "date",
  });
  schema.fields.push({
    name: "embeddings_updated_at",
    type: "date",
  });
  if (schema.RBAC) {
    if (!schema.fields.some((field) => field.name === "rights_mode")) {
      schema.fields.push({
        name: "rights_mode",
        type: "text",
        required: false,
        default: "private",
      });
    }
    if (!schema.fields.some((field) => field.name === "created_by")) {
      // Nullable in the API: item tables store created_by as text and rows
      // created through the SDK (processors, sources, tools) may carry none,
      // so a non-null field would fail every list that selects it.
      schema.fields.push({
        name: "created_by",
        type: "number",
        required: false,
        default: 0,
      });
    }
  }
  return schema;
};

/**
 * Distributed rate-limit counters for the public OTP routes.
 *
 * These live in Postgres rather than Redis on purpose: the routes that need
 * limiting (`/api/public-auth/ensure-user` and NextAuth's
 * `/api/auth/signin/email`) run inside the Next.js frontend, which has no
 * Redis client and whose middleware runs on the Edge runtime — no TCP sockets,
 * so neither `redis` nor `pg` would work there. The frontend does already hold
 * a managed Postgres pool, shared across replicas.
 *
 * The table is declared HERE because the backend owns the schema. The frontend
 * only reads and writes rows; a second process issuing DDL against the same
 * database would be a migration source nobody expects.
 *
 * `key` is a namespaced counter identity, e.g. "ip:203.0.113.4:15m" or
 * "email:someone@example.com:1h". Old rows are harmless: a window whose start
 * has aged out is reset in place on the next write.
 */
const otpSendAttemptsSchema: ExuluTableDefinition = {
  type: "otp_send_attempts",
  name: {
    plural: "otp_send_attempts",
    singular: "otp_send_attempt",
  },
  fields: [
    {
      name: "key",
      type: "text",
      index: true,
      unique: true,
      required: true,
    },
    {
      name: "count",
      type: "number",
      required: true,
    },
    {
      name: "window_start",
      type: "date",
      required: true,
    },
  ],
};

export const coreSchemas = {
  get: () => {

    const license = checkLicense()

    const schemas: any = {
      agentsSchema: (): ExuluTableDefinition => addCoreFields(agentsSchema),
      agentMessagesSchema: (): ExuluTableDefinition => addCoreFields(agentMessagesSchema),
      agentSessionsSchema: (): ExuluTableDefinition => addCoreFields(agentSessionsSchema),
      modelsSchema: (): ExuluTableDefinition => addCoreFields(modelsSchema),
      projectsSchema: (): ExuluTableDefinition => addCoreFields(projectsSchema),
      usersSchema: (): ExuluTableDefinition => addCoreFields(usersSchema),
      skillsSchema: (): ExuluTableDefinition => addCoreFields(skillsSchema),
      statisticsSchema: (): ExuluTableDefinition => addCoreFields(statisticsSchema),
      variablesSchema: (): ExuluTableDefinition => addCoreFields(variablesSchema),
      platformConfigurationsSchema: (): ExuluTableDefinition => addCoreFields(platformConfigurationsSchema),
      promptLibrarySchema: (): ExuluTableDefinition => addCoreFields(promptLibrarySchema),
      entityTypeSettingsSchema: (): ExuluTableDefinition => addCoreFields(entityTypeSettingsSchema),
      promptFavoritesSchema: (): ExuluTableDefinition => addCoreFields(promptFavoritesSchema),
      memoryUsagesSchema: (): ExuluTableDefinition => addCoreFields(memoryUsagesSchema),
      memoryConflictsSchema: (): ExuluTableDefinition => addCoreFields(memoryConflictsSchema),
      memoryJudgementsSchema: (): ExuluTableDefinition => addCoreFields(memoryJudgementsSchema),
      memoryConflictScansSchema: (): ExuluTableDefinition => addCoreFields(memoryConflictScansSchema),
      contextProjectionsSchema: (): ExuluTableDefinition => addCoreFields(contextProjectionsSchema),
      contextMapTopicsSchema: (): ExuluTableDefinition => addCoreFields(contextMapTopicsSchema),
      contextPresetsSchema: (): ExuluTableDefinition => addCoreFields(contextPresetsSchema),
      contextFoldersSchema: (): ExuluTableDefinition => addCoreFields(contextFoldersSchema),
      sharedArtifactsSchema: (): ExuluTableDefinition => addCoreFields(sharedArtifactsSchema),
      transcriptionJobsSchema: (): ExuluTableDefinition => addCoreFields(transcriptionJobsSchema),
      imageGenerationsSchema: (): ExuluTableDefinition => addCoreFields(imageGenerationsSchema),
      otpSendAttemptsSchema: (): ExuluTableDefinition => addCoreFields(otpSendAttemptsSchema),
    }

    if (license["agent-feedback"]) {
      schemas.feedbackSchema = (): ExuluTableDefinition => addCoreFields(feedbackSchema)
    }

    if (license["claim-check"]) {
      schemas.claimChecksSchema = (): ExuluTableDefinition => addCoreFields(claimChecksSchema)
    }

    if (license["rbac"]) {
      schemas.rolesSchema = (): ExuluTableDefinition => addCoreFields(rolesSchema)
      schemas.teamsSchema = (): ExuluTableDefinition => addCoreFields(teamsSchema)
      schemas.rbacSchema = (): ExuluTableDefinition => addCoreFields(rbacSchema)
    }

    if (license["evals"]) {
      schemas.testCasesSchema = (): ExuluTableDefinition => addCoreFields(testCasesSchema)
      schemas.evalSetsSchema = (): ExuluTableDefinition => addCoreFields(evalSetsSchema)
      schemas.evalRunsSchema = (): ExuluTableDefinition => addCoreFields(evalRunsSchema)
    }

    if (license["template-conversations"]) {
      schemas.workflowTemplatesSchema = (): ExuluTableDefinition => addCoreFields(workflowTemplatesSchema)
      schemas.workflowTriggersSchema = (): ExuluTableDefinition => addCoreFields(workflowTriggersSchema)
    }
    
    if (license["channels"]) {
      schemas.agentChannelsSchema = (): ExuluTableDefinition => addCoreFields(agentChannelsSchema)
      schemas.channelLinksSchema = (): ExuluTableDefinition => addCoreFields(channelLinksSchema)
    }

    if (license["queues"]) {
      schemas.jobResultsSchema = (): ExuluTableDefinition => addCoreFields(jobResultsSchema)
    }

    return schemas;
  },
};
