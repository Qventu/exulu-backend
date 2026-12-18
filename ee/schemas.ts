// Ee edition specific schemas

import { STATISTICS_TYPE_ENUM } from "@EXULU_TYPES/enums/statistics";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";

export const feedbackSchema: ExuluTableDefinition = {
    type: "feedback",
    name: {
        plural: "feedback",
        singular: "feedback",
    },
    fields: [
        {
            name: "description",
            type: "text",
        },
        {
            name: "status",
            type: "enum",
            enumValues: ["open", "solved"],
        },
        {
            name: "agent",
            type: "uuid",
        },
        {
            name: "session", // the agent session the feedback refers to
            type: "uuid",
        },
        {
            name: "score",
            type: "number", // can be any value but usually 0 for negative and 1 for positive
        },
        {
            name: "user",
            type: "number",
        }
    ]
}

/**
 * One stored claim check per assistant message (spec §5.2).
 *
 * `payload` holds the endpoint's whole response, so the chat can re-render a
 * panel after a reload without re-spending ~8 provider calls. `score_label` is
 * duplicated out of it only so a list view can colour a row without parsing
 * every payload — that list view still needs either a scoped route or a
 * verified RBAC story before it can be built; `graphql: false` below is not
 * an oversight blocking it.
 *
 * `graphql: false`: nothing consumes a GraphQL claim-checks API today — the
 * frontend reads these rows through the REST route the next task adds,
 * scoped to the calling user. `payload` holds the whole check result,
 * including the answer's sentences and verbatim quotes from source
 * documents — customer content — and the generated pagination/`ById`
 * surface's cross-tenant read scoping is not verified here, so this table
 * is kept off the auto-CRUD generator until it is. Same shape as
 * `workflowTriggersSchema` below.
 *
 * Because of that flag, registering this schema with `createSDL` is a
 * deliberate NO-OP for the GraphQL surface: `createSDL` skips every table with
 * `graphql: false` (src/graphql/schemas/index.ts, `if (table.graphql ===
 * false) continue`), so a printed SDL contains no `claim_check` type at all.
 * A `grep -c claim_check` over the SDL returning **zero is the expected
 * result**, not a missing registration — the stage-3 plan asked for a non-zero
 * count, which was never achievable. The registration exists so the table is
 * created and migrated by the initdb path like every other core table.
 *
 * Row uniqueness is (session, message_id, user) — read-scoping is by
 * (session, user), so a unique index on (session, message_id) alone would
 * let two different users racing the same session uuid and message id
 * collide on one row. A composite UNIQUE index on (session, message_id,
 * user) is created in init-exulu-db.ts (the schema's `index` flag is
 * informational only, same as `memoryUsagesSchema` in core-schema.ts) — it
 * backs the real upsert in src/exulu/claim-check/store.ts, which is
 * `onConflict(["session", "message_id", "user"]).merge()`, never a
 * delete-then-insert: a row belonging to a different user can never
 * conflict with, and therefore is never touched by, another user's write.
 */
export const claimChecksSchema: ExuluTableDefinition = {
    type: "claim_checks",
    graphql: false,
    name: {
        plural: "claim_checks",
        singular: "claim_check",
    },
    fields: [
        {
            name: "session",
            type: "uuid",
        },
        {
            name: "message_id",
            type: "text",
        },
        {
            name: "payload",
            type: "json",
        },
        {
            name: "score_label",
            type: "enum",
            enumValues: ["ok", "warn", "alert", "n/a"],
        },
        {
            name: "user",
            type: "number",
        },
    ],
}

export const rolesSchema: ExuluTableDefinition = {
    type: "roles",
    name: {
        plural: "roles",
        singular: "role",
    },
    fields: [
        {
            name: "name",
            type: "text",
        },
        {
            name: "agents",
            type: "text", // write | read access to agents
        },
        {
            name: "api",
            type: "text",
        },
        {
            name: "knowledge",
            type: "text", // read | write access to knowledge bases
        },
        {
            name: "workflows",
            type: "text", // write | read access to workflows
        },
        {
            name: "variables",
            type: "text", // write | read access to variables
        },
        {
            name: "users",
            type: "text", // write | read access to users
        },
        {
            name: "evals",
            type: "text", // write | read access to evals
        },
        {
            name: "budget_management",
            type: "text", // write | read access to budgets
        },
        {
            name: "inference",
            type: "boolean", // off by default, only true grants; the column defaults to false
        },
    ],
};

export const teamsSchema: ExuluTableDefinition = {
    type: "teams",
    name: {
        plural: "teams",
        singular: "team",
    },
    fields: [
        {
            name: "name",
            type: "text",
            index: true,
            unique: true,
            required: true,
        },
        {
            name: "description",
            type: "text",
        },
    ],
};

export const statisticsSchema: ExuluTableDefinition = {
    type: "tracking",
    // Counters come from server writers. Generic edits could forge observations.
    apiWrites: "super_admin",
    name: {
        plural: "tracking",
        singular: "tracking",
    },
    fields: [
        {
            name: "name",
            type: "text",
        },
        {
            name: "label",
            type: "text",
        },
        {
            name: "type",
            type: "enum",
            enumValues: Object.values(STATISTICS_TYPE_ENUM),
        },
        {
            name: "total",
            type: "number",
        },
        {
            name: "user",
            type: "number",
        },
        {
            name: "role",
            type: "uuid",
        },
        {
            name: "project",
            type: "uuid",
        },
    ],
};

export const testCasesSchema: ExuluTableDefinition = {
    type: "test_cases",
    name: {
        plural: "test_cases",
        singular: "test_case",
    },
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
            name: "inputs",
            type: "json",
            required: true,
        },
        {
            name: "expected_output",
            type: "longText",
            required: true,
        },
        {
            name: "expected_tools",
            type: "json",
        },
        {
            name: "expected_knowledge_sources",
            type: "json",
        },
        {
            name: "expected_agent_tools",
            type: "json",
        },
        {
            name: "eval_set_id",
            type: "uuid",
        },
    ],
};

export const evalSetsSchema: ExuluTableDefinition = {
    type: "eval_sets",
    name: {
        plural: "eval_sets",
        singular: "eval_set",
    },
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
    ],
};

export const jobResultsSchema: ExuluTableDefinition = {
    type: "job_results",
    name: {
        plural: "job_results",
        singular: "job_result",
    },
    fields: [
        {
            name: "job_id",
            type: "text",
        },
        {
            name: "state",
            type: "text",
        },
        {
            name: "error",
            type: "json",
        },
        {
            name: "label",
            type: "text",
            index: true,
        },
        {
            name: "tries",
            type: "number",
            default: 0,
        },
        {
            name: "result",
            type: "json",
        },
        {
            name: "metadata",
            type: "json",
        },
        // Knowledge V2 (KB-7): per-item pipeline tracking. Written at ENQUEUE
        // time (state "waiting") by the queue decorator so the item page can
        // detect waiting jobs — not only worker-started ones. `type` is the
        // job kind (processor/embedder/...); item + context indexed for the
        // item-page query.
        {
            name: "item",
            type: "text",
            index: true,
        },
        {
            name: "context",
            type: "text",
            index: true,
        },
        {
            name: "type",
            type: "text",
        },
        // Email-triggered routines (spec 2026-07-15 §3.3): run provenance +
        // session cross-link. `workflow` replaces label-substring filtering
        // (indexed via the composite index created in init-exulu-db.ts).
        // Pre-migration rows keep trigger = NULL (displayed as "—").
        {
            name: "trigger",
            type: "text",
        },
        {
            name: "trigger_metadata",
            type: "json",
        },
        {
            name: "session",
            type: "text",
        },
        {
            name: "workflow",
            type: "text",
        },
        // Work status of a routine run — the fachliche status people work
        // with (spec 2026-11-16-routine-work-status-design), separate from
        // the technical `state`. A key from the routine's work_statuses.
        {
            name: "work_status",
            type: "text",
            index: true,
        },
        {
            name: "work_status_updated_at",
            type: "date",
        },
        // { kind: "user" | "tool" | "agent" | "default", id?, user? }
        {
            name: "work_status_updated_by",
            type: "json",
        },
    ],
};

export const evalRunsSchema: ExuluTableDefinition = {
    type: "eval_runs",
    name: {
        plural: "eval_runs",
        singular: "eval_run",
    },
    RBAC: true,
    fields: [
        {
            name: "name",
            type: "text",
        },
        {
            name: "timeout_in_seconds",
            type: "number",
            default: 180,
        },
        {
            name: "eval_set_id",
            type: "uuid",
            required: true,
        },
        {
            name: "agent_id",
            type: "uuid",
            required: true,
        },
        {
            name: "eval_functions",
            type: "json",
            required: true,
        },
        {
            name: "config",
            type: "json",
        },
        {
            name: "scoring_method",
            type: "enum",
            enumValues: ["median", "sum", "average"],
            required: true,
        },
        {
            name: "pass_threshold",
            type: "number",
            required: true,
        },
        {
            name: "test_case_ids",
            type: "json",
            required: true,
        },
    ],
};

export const rbacSchema: ExuluTableDefinition = {
    type: "rbac",
    name: {
        plural: "rbac",
        singular: "rbac",
    },
    graphql: false,
    fields: [
        {
            name: "entity",
            type: "text",
            required: true,
        },
        {
            name: "access_type",
            type: "text",
            required: true,
        },
        {
            name: "target_resource_id",
            type: "uuid",
            required: true,
        },
        {
            name: "role_id",
            type: "uuid",
        },
        {
            name: "team_id",
            type: "uuid",
        },
        {
            name: "user_id",
            type: "number",
        },
        /* {
                name: "project_id",
                type: "uuid"
            }, */
        {
            name: "rights",
            type: "text",
            required: true,
        },
    ],
};


export const workflowTemplatesSchema: ExuluTableDefinition = {
    type: "workflow_templates",
    name: {
      plural: "workflow_templates",
      singular: "workflow_template",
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
        name: "agent",
        type: "uuid",
      },
      {
        name: "steps_json",
        type: "json",
        required: true,
      },
      // Escape hatch for the approval behavior change (spec §5.2): when true
      // the run keeps the legacy blanket tool pre-approval and never pauses.
      {
        name: "auto_approve_tools",
        type: "boolean",
        default: false,
      },
      // Per-routine work statuses: { statuses: [{ key, label, color?, done? }], default }.
      // null / empty list = feature off for this routine.
      {
        name: "work_statuses",
        type: "json",
      },
      {
        name: "queue",
        type: "text"
      }
    ],
  };

  // Chat channels (WhatsApp first): one row per agent and channel type.
  // RBAC false and graphql false, same as workflow_triggers: access is checked
  // through the parent agent in the channel routes, never through auto-CRUD.
  // secrets and verify_token are hidden, so they never appear in a read payload.
  export const agentChannelsSchema: ExuluTableDefinition = {
      type: "agent_channels",
      name: {
        plural: "agent_channels",
        singular: "agent_channel",
      },
      RBAC: false,
      graphql: false,
      fields: [
        { name: "agent", type: "uuid", required: true, index: true },
        { name: "type", type: "text", required: true },
        { name: "enabled", type: "boolean", default: false },
        { name: "config", type: "json" },
        { name: "secrets", type: "text", hidden: true },
        { name: "verify_token", type: "text", hidden: true },
      ],
    };

  // Links a channel identity (for WhatsApp the sender's phone number) to an
  // Exulu user. Unique on (channel, identity), created in init-exulu-db.
  export const channelLinksSchema: ExuluTableDefinition = {
      type: "channel_links",
      name: {
        plural: "channel_links",
        singular: "channel_link",
      },
      RBAC: false,
      graphql: false,
      fields: [
        { name: "channel", type: "uuid", required: true, index: true },
        { name: "identity", type: "text", required: true },
        { name: "user", type: "number", required: true, index: true },
        { name: "linked_at", type: "date" },
        { name: "expires_at", type: "date" },
        { name: "revoked_at", type: "date" },
        { name: "last_seen_at", type: "date" },
      ],
    };

  // Email-triggered routines (spec §3.1): one inbound trigger per routine.
  // RBAC is false — access is checked via the parent workflow_templates row
  // (routine read for listing, routine write + workflows:write role for CRUD),
  // resolved explicitly in the custom GraphQL resolvers. graphql: false keeps
  // the auto-CRUD generator away from this table; the API surface is the
  // custom workflowTriggers / upsertWorkflowEmailTrigger / deleteWorkflowTrigger
  // resolvers only.
  export const workflowTriggersSchema: ExuluTableDefinition = {
      type: "workflow_triggers",
      name: {
        plural: "workflow_triggers",
        singular: "workflow_trigger",
      },
      RBAC: false,
      graphql: false,
      fields: [
        {
          name: "workflow",
          type: "uuid",
          required: true,
        },
        {
          // 'email' for now; extensible ('webhook' later).
          name: "type",
          type: "text",
          required: true,
        },
        {
          name: "enabled",
          type: "boolean",
          default: false,
        },
        // Secret capability URL key: base64url randomBytes(32). Both routes
        // and authorizes the webhook (POST /webhooks/routine/:secret).
        { name: "secret", type: "text", required: true, unique: true, index: true },
        // Optional per-trigger HMAC shared secret, AES-encrypted at rest.
        { name: "signing_secret", type: "text" },
        // Stamped on every verified webhook hit; per-trigger setup aid.
        { name: "last_fired_at", type: "date" },
        {
          // allowed_senders / filters / filtered_run_retention /
          // rate_limit_per_hour / sender_rate_limit_per_hour (spec §3.1).
          name: "config",
          type: "json",
          required: true,
        },
        {
          // Captured from the admin who saves the trigger; email runs execute
          // under this identity (same principle as cron).
          name: "run_as_user",
          type: "number",
        },
        {
          name: "run_as_role",
          type: "uuid",
        },
        {
          // RBAC:false means addCoreFields does not add created_by; add it
          // explicitly (audit trail, spec §3.1 core fields).
          name: "created_by",
          type: "number",
        },
      ],
    };
