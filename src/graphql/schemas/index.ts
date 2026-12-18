import { managedContextId } from "@SRC/exulu/managed-contexts";
import { SERVER_OWNED_FIELDS } from "@SRC/exulu/protected-config-keys";
import { knowledgeAgentsResolver, knowledgeAgentType } from "../resolvers/knowledge-search";
import { knowledgeHealth } from "../resolvers/knowledge-health";
import { fileKnowledgeBase } from "@SRC/postgres/knowledge-folders";
import type { User } from "@EXULU_TYPES/models/user";
import { canReadContext, guardKnowledgeOperations, isMemoryWorkspace } from "../knowledge-access";
import type { ContextRegistry } from "@SRC/exulu/managed-contexts";
import { knowledgeBaseTypes, knowledgeBaseResolvers, managementFor } from "../managed-contexts";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import { mapExuluFieldTypesToGraphqlTypes } from "@SRC/graphql/utilities/map-types";
import { makeExecutableSchema } from "@graphql-tools/schema";
import GraphQLJSON from "graphql-type-json";
import cron from "cron-validator";
import { parseRerankerModels } from "@SRC/exulu/litellm/parse-reranker-models";
import {
  parseEmbeddingModels,
  resolveLiteLLMConfigPath,
} from "@SRC/exulu/litellm/parse-embedding-models";
import type { ExuluTool } from "@SRC/exulu/tool";
import type { ExuluContext } from "@SRC/exulu/context";
import { getTableName } from "@SRC/exulu/context.ts";
import type { ExuluQueueConfig } from "@EXULU_TYPES/queue-config";
import type { ExuluWorkflow } from "@EXULU_TYPES/workflow";
import { sanitizeName } from "@SRC/utils/sanitize-name.ts";
import { postgresClient } from "@SRC/postgres/client.ts";
import { checkRecordAccess } from "@SRC/utils/check-record-access.ts";
import type { ExuluAgent } from "@EXULU_TYPES/models/agent";
import type { EvalRun } from "@EXULU_TYPES/models/eval-run";
import type { ExuluConfig } from "@SRC/exulu/app/index.ts";
import { queues as ExuluQueues, global_queues } from "@EE/queues/queues";
import { redisClient as getRedisClient } from "@SRC/redis/client.ts";
import { assertQueueAccess, createQueueMutationResolvers, type QueueAccessDeps } from "@SRC/graphql/queue-access";
import type { BullMqJobData } from "@EE/queues/decorator.ts";
import { v4 as uuidv4 } from "uuid";
import { JOB_STATUS_ENUM, TERMINAL_JOB_STATES } from "@EXULU_TYPES/enums/jobs";
import type { UIMessage } from "ai";
import { createAgenticRetrievalTool } from "@EE/agentic-retrieval/pipeline/index";
import { createKbEditorPickerTool } from "@SRC/templates/tools/context-write-tools";
import { createCreateProjectPickerTool } from "@SRC/templates/tools/create-project-tool";
import { createSkillAuthorPickerTool } from "@SRC/templates/tools/skill-author-tools";
import { GraphQLDate, GraphQLDecimal } from "@SRC/graphql/types";
import { resolveAvailableQueues, resolveContextQueues } from "@SRC/graphql/available-queues";
import { getRequestedFields } from "@SRC/graphql/resolvers/utils";
import { applyAccessControl, hasAgentsReadAccess, hasAgentsWriteAccess, hasKnowledgeReadAccess } from "@SRC/graphql/utilities/access-control";
import { RBACResolver } from "../../../ee/rbac-resolver.ts";
import { resolveRbacField } from "./rbac-field";
import { createQueries } from "@SRC/graphql/resolvers";
import { convertContextToTableDefinition } from "@SRC/graphql/utilities/convert-context-to-table-definition";
import { getJobsByQueueName } from "../resolvers/job-queues";
import { createMutations, buildTranscriptsSettingsInfo } from "../mutations";
import type { ExuluEval } from "@SRC/exulu/evals";
import { exuluApp } from "@SRC/exulu/app/singleton";
import { processUiMessagesFlow, validateWorkflowPayload } from "@EE/workers.ts";
import { createRunSession } from "@SRC/exulu/routines/run-session.ts";
import { cancelRoutineRunRow, casJobResultState, deleteRoutineRunRow, parseRunMetadata } from "@SRC/exulu/routines/run-state.ts";
import { guardRoutineWorkStatusWrites } from "@SRC/exulu/routines/work-status-save.ts";
import { readWorkflowSchedule, removeWorkflowSchedule, workflowScheduleKey } from "@SRC/exulu/routines/schedule.ts";
import { defaultWorkStatusColumns, loadRoutineWorkStatusConfig, setRunWorkStatusManually } from "@SRC/exulu/routines/work-status-store.ts";
import { applyRoutineRunFilters, mapRoutineRunRow } from "@SRC/exulu/routines/runs-query.ts";
import { routineRunForSession } from "@SRC/exulu/routines/run-for-session.ts";
import { workflowTemplatesSchema } from "@EE/schemas";
import { checkLicense } from "@EE/entitlements.ts";
import { buildSessionOptimizationInfo } from "@EE/session-optimization/settings";
import { readSavings } from "@EE/session-optimization/savings";
import fs from "fs";
import { transcriptionService } from "@SRC/exulu/transcription/service";
import { transcriptionClient } from "@SRC/exulu/transcription/client";
import { assertOwnsTranscriptionJob as assertOwnsTranscriptionJobShared } from "@SRC/exulu/transcription/authorize";
import {
  liveRecordingService,
  liveRecordingEnabled,
  LIVE_RECORDING_DISABLED_MESSAGE,
} from "@SRC/exulu/transcription/live-recording";
import { controlMeeting } from "@SRC/exulu/recall/controls";
import { recallService } from "@SRC/exulu/recall/service";
import { recallEnabled, RECALL_NOT_CONFIGURED_MESSAGE } from "@SRC/exulu/recall/env";
import {
  validateEmailTriggerConfig,
  generateTriggerSecret,
  generateSigningSecret,
} from "@SRC/exulu/email-inbound/trigger-config";
import { encrypt } from "@SRC/exulu/auth/credential-store";
import type { WorkflowTriggerRow } from "@SRC/exulu/email-inbound/types";
import {
  toWorkflowTriggerPayload,
  insertTriggerWithSecretRetry,
} from "@SRC/exulu/email-inbound/resolver-helpers";
import {
  detectPayloadFormat,
  extractMultipartMimePart,
} from "@SRC/exulu/email-inbound/adapters";
import { handleEmailIntake } from "@SRC/exulu/email-inbound/intake";
import { EMAIL_INBOUND_S3_PREFIX } from "@SRC/exulu/email-inbound/webhook";
import { uploadFile } from "@SRC/uppy";
import { randomUUID } from "node:crypto";
import { createAgentTool } from "@SRC/exulu/agent-as-tool.ts";
import { checkMemoryBase } from "@SRC/exulu/memory/memory-base";
import { agentAccessPreview } from "@SRC/graphql/resolvers/agent-access-preview";
import { memoryNetwork } from "@SRC/graphql/resolvers/memory-network";
import { memoryBaseStats } from "@SRC/graphql/resolvers/memory-base-stats";
import { memoryBaseContributors } from "@SRC/graphql/resolvers/memory-base-contributors";
import { listMemoryBases, countAgents } from "@SRC/graphql/resolvers/memory-bases";
import { memoryBaseUnusedIds, memoryBaseUsage, memoryUsage, memoryUsageByIds } from "@SRC/graphql/resolvers/memory-usage";
import { hydrateConflictRow, memoryConflictCounts, memoryConflicts, memoryConflictsForMemory } from "@SRC/graphql/resolvers/memory-conflicts";
import { contextMapEdges, contextMapItem, contextMapPoints, contextMapTopics, contextProjectionStatus } from "@SRC/graphql/resolvers/context-map";
import { EDGE_LIMIT_DEFAULT, POINTS_LIMIT_DEFAULT } from "@SRC/exulu/projection/constants";
import { resolveConflict, suggestMerge } from "@SRC/exulu/memory/conflicts/resolve";
import { runScan } from "@SRC/exulu/memory/conflicts/scan";
import { makeMergeSuggester, makeModelJudge } from "@SRC/exulu/memory/conflicts/judge";
import { isSidekickAgentId } from "@EE/sidekick/access";
import { changingActionsForRoutine } from "@EE/invoke-skills/skill-actions/tool";

/* 
Auto generate schemas based on Exulu Table definitions in core-schema.ts
and the fields provided by the implementation at the customer through 
ExuluContext.
*/
// Managed bases may have different choices for the same field name. Keep
// their GraphQL enum and filter types local to the base, preserving existing
// code-defined enum names for clients that refer to them directly.
function enumTypeName(table: ExuluTableDefinition, field: { name: string }) {
  const prefix = table.type === "items" && managedContextId.test(table.id ?? "") ? table.id + "_" : "";
  return prefix + field.name + "Enum";
}

function fieldType(table: ExuluTableDefinition, field: ExuluTableDefinition["fields"][number]) {
  return field.type === "enum" && field.enumValues
    ? enumTypeName(table, field)
    : mapExuluFieldTypesToGraphqlTypes(field);
}

export function createExuluContextsTypeDefs(table: ExuluTableDefinition): string {
  // Generate enum definitions for enum fields
  const enumDefs: string = table.fields
    .filter((field) => field.type === "enum" && field.enumValues)
    .map((field) => {
      if (!field.enumValues) {
        return null;
      }
      const enumValues = field.enumValues
        .map((value) => {
          // Convert enum values to valid GraphQL identifiers
          const sanitized = String(value)
            .replace(/[^a-zA-Z0-9_]/g, "_")
            .replace(/^[0-9]/, "_$&")
            .toUpperCase();
          return `  ${sanitized}`;
        })
        .join("\n");
      return `
  enum ${enumTypeName(table, field)} {
  ${enumValues}
  }`;
    })
    .filter((enumDef) => enumDef !== null)
    .join("\n");

  // Hidden fields (hidden: true) are write-only secrets: excluded from the
  // GraphQL object type so they can never be read via any query or mutation
  // return payload.
  const graphqlFields = table.fields.filter((field) => field.hidden !== true);
  let fields = graphqlFields.map((field) => {
    const type = fieldType(table, field);
    const required = field.required ? "!" : "";
    return `  ${field.name}: ${type}${required}`;
  });

  if (table.type === "items") {
    fields.push("  averageRelevance: Float");
    fields.push("  totalRelevance: Float");
    fields.push("  chunks: [ItemChunks]");
  }

  if (table.name.singular === "agent") {
    fields.push("  providerName: String");
    fields.push("  modelName: String");
    fields.push("  streaming: Boolean");
    fields.push("  capabilities: AgentCapabilities");
    fields.push("  maxContextLength: Int");
    fields.push("  authenticationInformation: String");
    fields.push("  systemInstructions: String");
    fields.push("  slug: String");
    fields.push("  guest_has_password: Boolean");
  }

  if (table.name.singular === "workflow_template") {
    fields.push("  variables: [String]");
  }

  // Computed budget field: resolved from LiteLLM at query time (not a DB
  // column). Null when the entity has no budget. See finalizeRequestedFields.
  if (
    ["user", "role", "team", "project", "agent", "workflow_template"].includes(table.name.singular)
  ) {
    fields.push("  budget: JSON");
  }

  // Add RBAC field if enabled
  const rbacField = table.RBAC ? "  RBAC: RBACData" : "";

  // Allow defining a custom id type (for example the users entity has type number because of next-auth)
  const typeDef = `
    type ${table.name.singular} {
    ${fields.join("\n")}
      ${table.fields.find((field) => field.name === "id") ? "" : "id: ID!"}
  ${rbacField}
    }
    `;

  // Add RBAC input field if enabled
  const rbacInputField = table.RBAC ? "  RBAC: RBACInput" : "";

  // Input type includes hidden secret fields (password, apikey, anthropic_token,
  // temporary_token) because the mutation layer reads and hashes/stores them —
  // they must remain writable via input even though they are excluded from read
  // payloads (graphqlFields above). The sole name-based exclusion here is
  // guest_password_hash: clients must never set it directly; they use the
  // guest_password input field instead (the resolver derives the hash).
  // Server-owned columns (SERVER_OWNED_FIELDS, e.g. skills.request_approvals) are readable
  // but never accepted from a client.
  const serverOwned = SERVER_OWNED_FIELDS[table.name.plural] ?? [];
  const inputFields = table.fields.filter(
    (f) => f.name !== "guest_password_hash" && !serverOwned.includes(f.name),
  );
  const inputExtra =
    table.name.singular === "agent" ? "  guest_password: String" : "";
  const inputDef = `
  input ${table.name.singular}Input {
  ${inputFields.map((f) => `  ${f.name}: ${fieldType(table, f)}`).join("\n")}
  ${inputExtra}
  ${rbacInputField}
  }
  `;

  return enumDefs + typeDef + inputDef;
}

export function createExuluContextsFilterTypeDefs(table: ExuluTableDefinition): string {
  // Hidden fields (hidden: true) are write-only secrets: excluded from all
  // Filter input types so clients cannot use boolean / timing oracles to
  // enumerate or probe secret values (bcrypt hashes, tokens, API keys, etc.).
  const filterFields = table.fields.filter((field) => field.hidden !== true);
  const fieldFilters = filterFields.map((field) => {
    const type = fieldType(table, field);
    return `
    ${field.name}: FilterOperator${type}`;
  });

  let operatorTypes = "";
  let enumFilterOperators: string[] = [];
  const tableNameSingularUpperCaseFirst =
    table.name.singular.charAt(0).toUpperCase() + table.name.singular.slice(1);

  // Create enum-specific filter operators
  enumFilterOperators = filterFields
    .filter((field) => field.type === "enum" && field.enumValues)
    .map((field) => {
      const enumName = enumTypeName(table, field);
      return `
  input FilterOperator${enumName} {
    eq: ${enumName}
    ne: ${enumName}
    in: [${enumName}]
    and: [FilterOperator${enumName}]
    or: [FilterOperator${enumName}]
  }`;
    });

  // Create filter operator types for each field type
  operatorTypes += `
  input FilterOperatorString {
    eq: String
    ne: String
    in: [String]
    contains: String
    and: [FilterOperatorString]
    or: [FilterOperatorString]
  }
  
  input FilterOperatorDate {
    lte: Date
    gte: Date
    lt: Date
    gt: Date
    and: [FilterOperatorDate]
    or: [FilterOperatorDate]
  }
  
  input FilterOperatorFloat {
    eq: Float
    ne: Float
    lte: Float
    gte: Float
    lt: Float
    gt: Float
    in: [Float]
    and: [FilterOperatorFloat]
    or: [FilterOperatorFloat]
  }

  input FilterOperatorDecimal {
    eq: Decimal
    ne: Decimal
    lte: Decimal
    gte: Decimal
    lt: Decimal
    gt: Decimal
    in: [Decimal]
    and: [FilterOperatorDecimal]
    or: [FilterOperatorDecimal]
  }
  
  input FilterOperatorBoolean {
    eq: Boolean
    ne: Boolean
    in: [Boolean]
    and: [FilterOperatorBoolean]
    or: [FilterOperatorBoolean]
  }
  
  input FilterOperatorJSON {
    eq: JSON
    ne: JSON
    in: [JSON]
    contains: JSON
  }
  
  input SortBy {
    field: String!
    direction: SortDirection!
  }
  
  enum SortDirection {
    ASC
    DESC
  }
  
  ${enumFilterOperators.join("\n")}
  
  input Filter${tableNameSingularUpperCaseFirst} {
  ${fieldFilters.join("\n")}
  }`;

  return operatorTypes;
}

/**
 * The slice of the generated SDL that takes no argument from `createSDL` —
 * exported so a GraphQL-parse regression test can reach it without building an
 * executable schema or touching a resolver.
 *
 * A FUNCTION, deliberately, and it must stay one. It interpolates module-level
 * runtime state — `ExuluQueues.list` for `QueueEnum`, among others — and a
 * template literal is evaluated where it is written. As a module-level `const`
 * it rendered at import time, before any `ExuluQueues.register()` call site has
 * run (every one of them is inside a function body, and this module is imported
 * transitively by `routes.ts` long before `ExuluApp.create()` executes). The
 * result was `enum QueueEnum { NO_QUEUES }` baked into the schema, which still
 * parses, still type-checks and still passes every test — while making
 * `queue`, `jobs`, `drainQueue`, `pauseQueue`, `resumeQueue`, `deleteJob` and
 * `retryJob` reject every call, since each takes a `QueueEnum!`.
 */
export function genericTypes(): string {
  return `

type AgentCapabilities {
    text: Boolean
    images: [String]
    files: [String]
    audio: [String]
    video: [String]
}

type AgentEvalFunction {
    id: ID!
    name: String!
    description: String!
    config: [AgentEvalFunctionConfig!]
}

type AgentEvalFunctionConfig {
    name: String!
    description: String!
}

type ItemChunks {
    chunk_id: String!
    chunk_metadata: JSON!
    chunk_index: Int!
    chunk_content: String!
    chunk_source: String!
    chunk_created_at: Date!
    chunk_updated_at: Date!
}

type Provider {
  id: ID!
  name: String!
  description: String
  providerName: String
  provider: String
  modelName: String
  type: EnumProviderType!
  authenticationInformation: String
  maxContextLength: Int
  capabilities: JSON
}

type Eval {
    id: ID!
    name: String!
    description: String!
    llm: Boolean!
    config: [EvalConfig!]
}

type EvalConfig {
    name: String!
    description: String!
}

type Context {
    management: KnowledgeBaseManagement
    id: ID!
    name: String!
    description: String
    embedder: Embedder
    slug: String
    active: Boolean
    fields: JSON
    configuration: JSON
    sources: [ContextSource]
    processor: ContextProcessor
    """
    Health aggregates over non-archived items (knowledge V2 KB-3/KB-4).
    Computed lazily — only when one of these fields is selected — so plain
    context queries pay nothing. item_count: total; chunk_total: SUM of
    chunks_count; stuck_count: items with 0/NULL chunks; stale_count: items
    whose embeddings are older than 30 days.
    """
    item_count: Int
    chunk_total: Int
    stuck_count: Int
    stale_count: Int
    indexing_count: Int
    indexing_ids: [ID!]
    review_items: [KnowledgeReviewItem!]
    last_updated_at: String
    memoryBase: MemoryBaseCheck!
}
type KnowledgeReviewItem { id: ID!, name: String }
type MemoryBaseCheck {
    ok: Boolean!
    missing: [String!]!
}
type MemoryBaseUser {
    id: Int!
    name: String!
}
type MemoryNetworkNode {
    id: ID!
    name: String
    type: String
    createdAt: Date
    links: [ID!]!
    x: Float
    y: Float
    z: Float
}
type MemoryBaseStats {
    total: Int!
    public: Int!
    private: Int!
    contributors: Int!
    visible: Int!
    lastSavedAt: String
    lastSavedBy: MemoryBaseUser
}
type MemoryBaseAgent {
    id: ID!
    name: String!
}
type MemoryBase {
    id: ID!
    name: String!
    description: String
    valid: Boolean!
    missing: [String!]!
    missingFromCode: Boolean!
    agents: [MemoryBaseAgent!]!
    stats: MemoryBaseStats
}
type MemoryUsageSummary { memoryId: ID!  count: Int!  lastUsedAt: String }
type MemoryUsageEntry {
    sessionId: String
    messageId: String!
    usedAt: String!
    agent: MemoryBaseAgent
    user: MemoryBaseUser
    title: String
}
type MemoryUsage { count: Int!  lastUsedAt: String  recent: [MemoryUsageEntry!]! }
type MemoryWeekBucket { weekStart: String!  count: Int! }
type MemoryMostUsed { id: ID!  information: String!  count: Int!  lastUsedAt: String }
type MemoryBaseUsage {
    used: Int!
    neverUsed: Int!
    stale: Int!
    mostUsed: [MemoryMostUsed!]!
    newPerWeek: [MemoryWeekBucket!]!
}
enum MemoryUnusedMode { NEVER  STALE }
enum MemoryConflictAction { KEEP  MERGE  NOT_CONFLICT }
input MemoryMergeInput { information: String!  type: String }
type MemoryConflictMember { id: ID!  information: String!  type: String  author: MemoryBaseUser  createdAt: String!  usedCount: Int! }
type MemoryConflict { id: ID!  kind: String!  status: String!  similarity: Float!  reason: String  members: [MemoryConflictMember!]!  scannedAt: String!  resolvedAt: String  resolution: String  mergedInto: ID }
type MemoryConflictCounts { open: Int!  memoriesInvolved: Int!  lastScanAt: String }
type MemoryConflictsForMemory { open: [MemoryConflict!]!  mergedFrom: [MemoryConflictMember!]! }
type MemoryConflictScanResult { open: Int!  duplicateGroups: Int!  contradictionGroups: Int!  judged: Int!  unjudged: Int!  skipped: Int!  scannedAt: String! }
type MemoryMergeSuggestion { information: String!  type: String }
enum ContextMapMode { DOCUMENTS  PASSAGES }
type ContextMapPoint {
    id: ID!
    itemId: ID!
    x: Float!
    y: Float!
    z: Float!
    """
    What a reader calls the document this point came from, or "" when the item
    has no name. This is what every surface titles a point with.

    A point carries no passage text. The answer used to include the chunk's
    opening, which was roughly 2.4 MB of a 5.8 MB response at the point cap,
    sent for every row to serve the one that gets selected — and unusable as a
    title anyway, since this product's ingestion injects a document header
    into every chunk. Read a selected point's detail through contextMapItem.
    """
    itemName: String!
    group: String
    chunks: Int!
    """
    When this point's ITEM was created, as epoch milliseconds, or null when the
    base never recorded it. Milliseconds rather than a date string because the
    field rides on every point and the client compares it against a slider.
    Never 0 for a missing value: 0 is 1970, which would park the point at the
    far left of every time filter instead of outside it.
    """
    createdAtMs: Float
}
"""
One item's own metadata, read when a point is selected. Separate from
ContextMapPoint on purpose: this is shown for one item at a time, and carrying
these columns on every point to serve a single selection is the wrong trade.
"""
type ContextMapItem {
    id: ID!
    name: String!
    "Chunks this item was split into, or null when the base never recorded it."
    chunks: Int
    "Characters of extracted text, or null when never recorded."
    textLength: Int
    "How the item entered the base, when recorded."
    source: String
    createdAt: String
    updatedAt: String
}
type ContextMapPoints { points: [ContextMapPoint!]!  total: Int!  sampled: Boolean! }
type ContextMapEdge { source: ID!  target: ID!  score: Float! }
type ContextMapTopic {
    id: ID!
    label: String!
    count: Int!
    x: Float!
    y: Float!
    z: Float!
}
type ContextProjectionStatus {
    fitted: Boolean!
    method: String
    fittedAt: String
    sampleSize: Int
    dims: Int
    components: Int
    residual: Float
    mappedChunks: Int!
    totalChunks: Int!
}
type Reranker {
    id: ID!
    name: String!
    description: String
}
type Embedder {
    model: String!
    queue: String
}
type ContextProcessor {
    name: String!
    description: String
    queue: String
    trigger: String
    timeoutInSeconds: Int
    generateEmbeddings: Boolean
}

type ContextSource {
    id: String!
    name: String!
    description: String!
    config: ContextSourceConfig!
}

type ContextSourceConfig {
    schedule: String
    queue: String
    retries: Int
    backoff: ContextSourceBackoff
    params: [ContextSourceParam!]
}

type ContextSourceParam {
    name: String!
    description: String!
    default: String
}

type ContextSourceBackoff {
    type: String
    delay: Int
}

type RunEvalReturnPayload {
    jobs: [String!]!
    count: Int!
}

type RunWorkflowReturnPayload {
    result: JSON
    job: String
    metadata: JSON
}

type WorkflowScheduleReturnPayload {
    status: String!
    job: String
}

type JobActionReturnPayload {
    success: Boolean!
}

type ContextField {
    name: String!
    type: String!
    unique: Boolean
    label: String
}

type Tool {
  id: ID!
  name: String!
  description: String
  category: String
  type: String
  config: JSON
}

type Job {
  id: String!
  name: String!
  returnvalue: JSON
  stacktrace: [String]
  finishedOn: Date
  processedOn: Date
  attemptsMade: Int
  failedReason: String
  state: String!
  data: JSON
  timestamp: Date
}

enum EnumProviderType {
  agent
}

enum QueueEnum {
  ${ExuluQueues.list.keys().toArray().length > 0 ? ExuluQueues.list.keys().toArray().join("\n") : "NO_QUEUES"}
}

enum JobStateEnum {
  ${JOB_STATUS_ENUM.active}
  ${JOB_STATUS_ENUM.waiting}
  ${JOB_STATUS_ENUM.delayed}
  ${JOB_STATUS_ENUM.failed}
  ${JOB_STATUS_ENUM.completed}
  ${JOB_STATUS_ENUM.paused}
  ${JOB_STATUS_ENUM.stuck}
  ${JOB_STATUS_ENUM.waiting_approval}
  ${JOB_STATUS_ENUM.filtered}
  ${JOB_STATUS_ENUM.cancelled}
}

enum StatisticsMode {
  count
  sum
  average
}

type StatisticsResult {
  group: String!
  value: String
}

type ChunkSourceDocument {
  url: String!
  filename: String!
  page: Int
}
`;
}

// Contexts can outlive a schema generation. Return the file column name
// without writing it back into the definition used on the next rebuild.
function contextFieldViews(context: ExuluContext) {
  return context.fields.map((field) => {
    const column = field.type === "file" && !field.name.endsWith("_s3key")
      ? field.name + "_s3key"
      : field.name;
    return { ...field, name: sanitizeName(column), label: field.name.replace("_s3key", "") };
  });
}

export function createSDL(
  tables: ExuluTableDefinition[],
  contexts: ExuluContext[],
  tools: ExuluTool[],
  config: ExuluConfig,
  evals: ExuluEval[],
  registry?: ContextRegistry,
) {
  const contextSchemas: ExuluTableDefinition[] = contexts.map((context) =>
    convertContextToTableDefinition(context),
  );

  // Adding fields to SDL that are not defined via
  // ExuluContext instances but added in the
  // provider at createItemsTable().
  tables.forEach((table) => {
    if (!table.fields.some((field) => field.name === "createdAt")) {
      table.fields.push({
        name: "createdAt",
        type: "date",
      });
    }
    if (!table.fields.some((field) => field.name === "updatedAt")) {
      table.fields.push({
        name: "updatedAt",
        type: "date",
      });
    }
  });

  tables = [...tables, ...contextSchemas];

  console.log("[EXULU] Creating SDL.");
  let typeDefs = `
    scalar JSON
    scalar Date
    type AgentAccessPreview { id: ID!, name: String, active: Boolean!, canConfigure: Boolean! }
    scalar Decimal
    ${knowledgeBaseTypes}
    ${knowledgeAgentType}

    type RBACData {
      type: String!
      users: [RBACUser!]
      roles: [RBACRole!]
      teams: [RBACTeam!]
    }

    type RBACUser {
      id: ID!
      rights: String!
    }

    type RBACRole {
      id: ID!
      rights: String!
    }

    type RBACTeam {
      id: ID!
      rights: String!
    }

    input RBACInput {
      users: [RBACUserInput!]
      roles: [RBACRoleInput!]
      teams: [RBACTeamInput!]
    }

    input RBACUserInput {
      id: ID!
      rights: String!
    }

    input RBACRoleInput {
      id: ID!
      rights: String!
    }

    input RBACTeamInput {
      id: ID!
      rights: String!
    }

    type Query {
    memoryPoolOptions: MemoryPoolOptions
    knowledgeBaseOptions: KnowledgeBaseOptions
    knowledgeAgents: [KnowledgeAgent!]!
    `;

  let mutationDefs = `
    type Mutation {
    moveKnowledgeBase(contextId: ID!, folderId: ID): Boolean!
    createMemoryPool(input: CreateMemoryPoolInput!): ID!
    createKnowledgeBase(input: CreateKnowledgeBaseInput!): ID!
    updateKnowledgeBase(input: UpdateKnowledgeBaseInput!): ID!
    `;

  let modelDefs = "";
  const resolvers = {
    JSON: GraphQLJSON,
    Date: GraphQLDate,
    Decimal: GraphQLDecimal,
    Query: {},
    Mutation: {},
  };

  resolvers.Query["knowledgeAgents"] = knowledgeAgentsResolver(contexts, tables);
  resolvers.Mutation["moveKnowledgeBase"] = async (_, { contextId, folderId }, { db, user }) => {
    if (!user?.super_admin || !contexts.some((base) => base.id === contextId))
      throw new Error("Cannot move this knowledge base.");
    return db.transaction((trx) => fileKnowledgeBase(trx, user, contextId, folderId ?? null));
  };
  const knowledgeBases = knowledgeBaseResolvers(registry, !!config?.fileUploads?.s3Bucket);
  resolvers.Query["knowledgeBaseOptions"] = knowledgeBases.options;
  resolvers.Query["memoryPoolOptions"] = knowledgeBases.memoryOptions;
  resolvers.Mutation["createMemoryPool"] = knowledgeBases.createMemory;
  resolvers.Mutation["createKnowledgeBase"] = knowledgeBases.create;
  resolvers.Mutation["updateKnowledgeBase"] = knowledgeBases.update;

  for (const table of tables) {
    // Skip tables with graphql: false
    if (table.graphql === false) {
      continue;
    }
    const tableNamePlural = table.name.plural.toLowerCase();
    const tableNameSingular = table.name.singular.toLowerCase();
    const tableNameSingularUpperCaseFirst =
      table.name.singular.charAt(0).toUpperCase() + table.name.singular.slice(1);

    typeDefs += `
        ${tableNameSingular === "agent"
        ? `${tableNameSingular}ById(id: ID!, project: ID): ${tableNameSingular}`
        : `${tableNameSingular}ById(id: ID!): ${tableNameSingular}`
      }

      ${tableNameSingular}ByIds(ids: [ID!]!): [${tableNameSingular}]!
      ${tableNamePlural === "agent_sessions" ? "myPinnedChats(agentId: ID!): [agent_session!]!" : ""}
      ${tableNamePlural}Pagination(limit: Int, page: Int, filters: [Filter${tableNameSingularUpperCaseFirst}], sort: SortBy): ${tableNameSingularUpperCaseFirst}PaginationResult
      ${tableNameSingular}One(filters: [Filter${tableNameSingularUpperCaseFirst}], sort: SortBy): ${tableNameSingular}
      ${tableNamePlural}Statistics(filters: [Filter${tableNameSingularUpperCaseFirst}], groupBy: String, limit: Int, mode: StatisticsMode = count, field: String): [StatisticsResult]!
    `;
    if (table.type === "items") {
      typeDefs += `
      ${tableNamePlural}VectorSearch(limit: Int, query: String!, method: VectorMethodEnum!, itemFilters: [Filter${tableNameSingularUpperCaseFirst}], cutoffs: SearchCutoffs, expand: SearchExpand, entityFilter: ${tableNameSingular}EntityFilterInput): ${tableNameSingular}VectorSearchResult
      ${tableNameSingular}ChunkById(id: ID!): ${tableNameSingular}VectorSearchChunk
      ${tableNameSingular}ChunkSourceDocument(id: ID!): ChunkSourceDocument
      ${tableNameSingular}StaleEntityCount: Int
      ${tableNameSingular}EntityModel: ${tableNameSingular}EntityModelInfo
      ${tableNameSingular}EntitiesForItem(item: ID!): [${tableNameSingular}ItemEntity!]
      ${tableNameSingular}EmbedderInfo: ${tableNameSingular}ContextEmbedderInfo
    `;
    }
    // todo add the fields of each table as filter options
    mutationDefs += `
      ${tableNamePlural}CreateOne(input: ${tableNameSingular}Input!, upsert: Boolean, generateEmbeddings: Boolean): ${tableNameSingular}MutationPayload
      ${tableNamePlural}CopyOneById(id: ID!): ${tableNameSingular}MutationPayload

      """
      merge: names of json fields in \`input\` whose value is a merge patch
      (only the keys given are changed, other stored keys are kept, and an
      explicit null deletes a key) rather than a full replacement. Omit to
      replace the whole field, as normal (spec 2026-11-09-typed-json-fields).
      Every name given must be a json field this same call sends a value for;
      one that is not is refused, not ignored. NOT concurrency-safe: a merge
      reads the stored value and writes the combined result as two separate
      statements, with no transaction or row lock, so two merges that OVERLAP
      in time can still lose one of them. Merges that are serialized (each
      awaited before the next) both land; overlapping edits to one item need
      to be serialized by the caller.
      """
      ${tableNamePlural}UpdateOne(where: [Filter${tableNameSingularUpperCaseFirst}], input: ${tableNameSingular}Input!, generateEmbeddings: Boolean, merge: [String]): ${tableNameSingular}MutationPayload
      """
      merge: names of json fields in \`input\` whose value is a merge patch
      (only the keys given are changed, other stored keys are kept, and an
      explicit null deletes a key) rather than a full replacement. Omit to
      replace the whole field, as normal (spec 2026-11-09-typed-json-fields).
      Every name given must be a json field this same call sends a value for;
      one that is not is refused, not ignored. NOT concurrency-safe: a merge
      reads the stored value and writes the combined result as two separate
      statements, with no transaction or row lock, so two merges that OVERLAP
      in time can still lose one of them. Merges that are serialized (each
      awaited before the next) both land; overlapping edits to one item need
      to be serialized by the caller.
      """
      ${tableNamePlural}UpdateOneById(id: ID!, input: ${tableNameSingular}Input!, generateEmbeddings: Boolean, merge: [String]): ${tableNameSingular}MutationPayload
      ${tableNamePlural}RemoveOneById(id: ID!): ${tableNameSingular}
      ${tableNamePlural}RemoveOne(where: JSON!): ${tableNameSingular}
    `;

    if (table.type === "items") {
      mutationDefs += `
    ${tableNameSingular}GenerateChunks(where: [Filter${tableNameSingularUpperCaseFirst}], limit: Int): ${tableNameSingular}GenerateChunksReturnPayload
    ${tableNameSingular}ExecuteSource(source: ID!, inputs: JSON!): ${tableNameSingular}ExecuteSourceReturnPayload
    ${tableNameSingular}StartImport(input: StartImportInput!): StartImportPayload
    ${tableNameSingular}CancelImport(jobResultId: ID!): CancelImportPayload
    ${tableNameSingular}DeleteChunks(where: [Filter${tableNameSingularUpperCaseFirst}], limit: Int): ${tableNameSingular}DeleteChunksReturnPayload
    ${tableNameSingular}BackfillEntities(onlyStale: Boolean, limit: Int): ${tableNameSingular}EntityBackfillPayload
    ${tableNameSingular}PurgeEntityType(type: String!): ${tableNameSingular}EntityPurgePayload
    ${tableNameSingular}SetEntityModel(model: String): ${tableNameSingular}EntityModelInfo
    ${tableNameSingular}SetEmbedder(model: String, queue: String): ${tableNameSingular}SetEmbedderPayload
    ${tableNameSingular}ExtractEntities(item: ID!): ${tableNameSingular}EntityExtractPayload
    ${tableNameSingular}DetachEntities(item: ID!): ${tableNameSingular}EntityDetachPayload
    `;

      if (table.RBAC) {
        mutationDefs += `
    ${tableNamePlural}BulkUpdateRBAC(ids: [ID!]!, rights_mode: String!, RBAC: RBACInput): ${tableNameSingular}BulkUpdateRBACPayload
    `;
        modelDefs += `
    type ${tableNameSingular}BulkUpdateRBACPayload {
      message: String!
      itemCount: Int!
    }
    `;
      }

      if (table.processor) {
        mutationDefs += `
    ${tableNameSingular}ProcessItem(item: ID!): ${tableNameSingular}ProcessItemFieldReturnPayload
    ${tableNameSingular}ProcessItems(limit: Int, filters: [Filter${tableNameSingularUpperCaseFirst}], sort: SortBy): ${tableNameSingular}ProcessItemFieldReturnPayload
    `;
      }

      modelDefs += `
    type ${tableNameSingular}GenerateChunksReturnPayload {
        message: String!
        items: Int!
        jobs: [String!]
    }

    type ${tableNameSingular}ExecuteSourceReturnPayload {
        message: String!
        jobs: [String!]
        items: [String!]
    }

    input StartImportMappingInput {
        header: String!
        fieldName: String
    }

    input StartImportAccessInput {
        rights_mode: String!
        users: JSON
        roles: JSON
        teams: JSON
    }

    input StartImportOptionsInput {
        skipEmbeddings: Boolean
        delimiter: String
    }

    input StartImportInput {
        s3Key: String!
        fileName: String!
        mapping: [StartImportMappingInput!]
        access: StartImportAccessInput!
        options: StartImportOptionsInput
        totalRows: Int
    }

    type StartImportPayload {
        jobResultId: ID!
    }

    type CancelImportPayload {
        ok: Boolean!
    }

    type ${tableNameSingular}ProcessItemFieldReturnPayload {
        message: String!
        results: [String]
        jobs: [String]
    }

    type ${tableNameSingular}DeleteChunksReturnPayload {
        message: String!
        items: Int!
        jobs: [String!]
    }

    enum VectorMethodEnum {
        cosineDistance
        hybridSearch
        tsvector
    }

    input SearchCutoffs {
        cosineDistance: Float
        hybrid: Float
        tsvector: Float
    }

    input SearchExpand {
        before: Int
        after: Int
    }

    type ${tableNameSingular}VectorSearchResult {
        chunks: [${tableNameSingular}VectorSearchChunk!]!
        context: VectoSearchResultContext!
        itemFilters: JSON!
        chunkFilters: JSON!
        query: String!
        method: VectorMethodEnum!
        entityInsights: ${tableNameSingular}EntityInsights
    }

    type ${tableNameSingular}VectorSearchChunk {
        chunk_content: String
        chunk_index: Int
        chunk_id: String
        chunk_source: String
        chunk_metadata: JSON
        chunk_created_at: Date
        chunk_updated_at: Date
        item_updated_at: Date
        item_created_at: Date
        item_id: String!
        item_external_id: String
        item_name: String!
        chunk_cosine_distance: Float
        chunk_fts_rank: Float
        chunk_hybrid_score: Float
        chunk_entities: [${tableNameSingular}ChunkEntity!]
        item_fields: JSON
    }

    type VectoSearchResultContext {
        name: String!
        id: ID!
        embedder: String!
    }

    input ${tableNameSingular}EntityRefInput {
        type: String!
        name: String!
    }

    input ${tableNameSingular}EntityFilterInput {
        entityIds: [ID!]
        entities: [${tableNameSingular}EntityRefInput!]
        mode: String
    }

    type ${tableNameSingular}ChunkEntity {
        id: ID!
        name: String!
        type: String!
    }

    type ${tableNameSingular}RelatedEntity {
        id: ID!
        name: String!
        type: String!
        weight: Float!
    }

    type ${tableNameSingular}QueryEntityInsight {
        id: ID!
        type: String!
        name: String!
        matchedInResults: Int!
        relatedDocCount: Int!
        relatedEntities: [${tableNameSingular}RelatedEntity!]!
    }

    type ${tableNameSingular}EntityInsights {
        queryEntities: [${tableNameSingular}QueryEntityInsight!]!
    }

    type ${tableNameSingular}EntityBackfillPayload {
        processed: Int!
        skipped: Int!
    }

    type ${tableNameSingular}EntityPurgePayload {
        removed: Int!
    }

    type ${tableNameSingular}EntityModelInfo {
        effectiveModel: String
        source: String
        databaseModel: String
        codeModel: String
    }

    type ${tableNameSingular}ContextEmbedderInfo {
        effectiveModel: String
        source: String
        databaseModel: String
        codeModel: String
        databaseQueue: String
        dimensionality: Int
        chunkCount: Int
        """
        True when effectiveModel names a model that is no longer a usable
        embedding model in config.litellm.yaml. The context reports a
        configured model, but hydration refuses it and search raises
        ContextEmbedderNotConfigured — surface it rather than showing a
        model that silently does not work.
        """
        effectiveModelUnavailable: Boolean
    }

    type ${tableNameSingular}SetEmbedderPayload {
        info: ${tableNameSingular}ContextEmbedderInfo!
        rebuild: String!
        itemsQueued: Int!
    }

    type ${tableNameSingular}EntityExtractPayload {
        extracted: Int!
    }

    type ${tableNameSingular}EntityDetachPayload {
        detached: Int!
    }

    type ${tableNameSingular}ItemEntity {
        id: ID!
        type: String!
        name: String!
        mentions: Int!
    }

`;
    }

    modelDefs += createExuluContextsTypeDefs(table);
    modelDefs += createExuluContextsFilterTypeDefs(table);

    modelDefs += `type ${tableNameSingular}MutationPayload {
        item: ${tableNameSingular}!
        job: String
      }`;
    modelDefs += `
type ${tableNameSingularUpperCaseFirst}PaginationResult {
  pageInfo: PageInfo!
  items: [${tableNameSingular}]!
}
type PageInfo {
  pageCount: Int!
  itemCount: Int!
  currentPage: Int!
  hasPreviousPage: Boolean!
  hasNextPage: Boolean!
}
`;
    const queries = createQueries(table, tools, contexts, config);
    const mutations = createMutations(table, contexts, tools, config);
    const base = table.type === "items" ? contexts.find((ctx) => ctx.id === table.id) : undefined;
    guardKnowledgeOperations(table, base, queries, "read");
    guardKnowledgeOperations(table, base, mutations, "write", config);
    Object.assign(resolvers.Query, queries);
    Object.assign(resolvers.Mutation, mutations);

    // Add RBAC resolver if enabled
    if (table.RBAC) {
      const rbacResolverName = table.name.singular;
      if (!resolvers[rbacResolverName]) {
        resolvers[rbacResolverName] = {};
      }
      resolvers[rbacResolverName].RBAC = async (parent: any, args: any, context: any) =>
        resolveRbacField(table, parent, context);
    }
  }

  // add additional resolvers
  typeDefs += `
   providers: ProviderPaginationResult
    `;

  typeDefs += `
    litellmCatalog: [LiteLLMModel!]!
    `;

  typeDefs += `
    availableEmbeddingModels: [EmbeddingModelOption!]!
    `;

  // The approval card's preview of a skill's request actions (host and key states).
  typeDefs += `
    skillRequestReview(skillId: ID, skillName: String, actionsYaml: String): JSON
    `;

  typeDefs += `
    workflowSchedule(workflow: ID!): WorkflowScheduleResult
    `;

  // Routine runs (spec §6) — powers the per-routine Runs section and /runs.
  typeDefs += `
    routineRuns(page: Int, limit: Int, workflow: ID, states: [String!], triggers: [String!], from: Date, to: Date, search: String, needsAttention: Boolean, workStatuses: [String!], workStatusOpen: Boolean): RoutineRunPage
    routineRunsNeedingAttentionCount: Float!
    routineRunForSession(session: ID!): RoutineRunForSession
    `;

  typeDefs += `
    queue(queue: QueueEnum!): QueueResult
    `;
  typeDefs += `
    queues: [AvailableQueue!]!
    `;

  typeDefs += `
    evals: EvalPaginationResult
    `;

  typeDefs += `
    contexts: ContextPaginationResult
    `;

  typeDefs += `
    rerankers: RerankerPaginationResult
    `;

  typeDefs += `
    contextById(id: ID!): Context
    `;

  typeDefs += `
    agentAccessPreview(userId: ID, search: String): [AgentAccessPreview!]!
    myWorkspaceFavourites: JSON!
    memoryBaseStats(contextId: ID!): MemoryBaseStats
    `;

  typeDefs += `
    memoryBaseContributors(contextId: ID!): [MemoryBaseUser!]!
    `;

  typeDefs += `
    memoryNetwork(contextId: ID!): [MemoryNetworkNode!]!
    memoryBases: [MemoryBase!]!
    `;

  typeDefs += `
    memoryAgentCount: Int!
    `;

  typeDefs += `
    memoryUsageByIds(contextId: ID!, ids: [ID!]!): [MemoryUsageSummary!]!
    memoryUsage(contextId: ID!, memoryId: ID!, limit: Int = 5): MemoryUsage
    memoryBaseUsage(contextId: ID!, staleDays: Int = 90): MemoryBaseUsage
    memoryBaseUnusedIds(contextId: ID!, mode: MemoryUnusedMode!, staleDays: Int = 90): [ID!]!
    memoryConflicts(contextId: ID!): [MemoryConflict!]!
    memoryConflictCounts(contextId: ID!): MemoryConflictCounts
    memoryConflictsForMemory(contextId: ID!, memoryId: ID!): MemoryConflictsForMemory
    `;

  // Vector map (3c-1 spec §5): the 3d cloud of a knowledge or memory base.
  // Gated on a signed-in user only - the rows themselves are filtered by
  // item-level access control, the same call <ctx>_itemsPagination makes.
  typeDefs += `
    contextMapPoints(contextId: ID!, mode: ContextMapMode = DOCUMENTS, groupField: String, search: String, limit: Int = ${POINTS_LIMIT_DEFAULT}): ContextMapPoints
    contextMapEdges(contextId: ID!, nodeId: ID!, mode: ContextMapMode = DOCUMENTS, limit: Int = ${EDGE_LIMIT_DEFAULT}): [ContextMapEdge!]!
    contextMapTopics(contextId: ID!): [ContextMapTopic!]!
    "Null when the item does not exist, is archived, or the viewer may not read it."
    contextMapItem(contextId: ID!, itemId: ID!): ContextMapItem
    contextProjectionStatus(contextId: ID!): ContextProjectionStatus
    `;

  typeDefs += `
    getUniquePromptTags: [String!]!
    `;

  typeDefs += `
    getUniqueSkillTags: [String!]!
    `;

  // Transcripts settings (spec §5): one workspace-level settings object,
  // registered once here like litellmCatalog/availableEmbeddingModels above —
  // NOT per context table. Each field resolves database -> env -> code, so
  // the settings page can show where a value came from.
  typeDefs += `
    transcriptsSettings: TranscriptsSettingsInfo!
    `;

  mutationDefs += `
    setTranscriptsSettings(input: TranscriptsSettingsInput!): TranscriptsSettingsInfo!
    `;

  // Session optimization: the instance-wide switch and measure values (EE).
  typeDefs += `
    sessionOptimizationSettings: SessionOptimizationSettings!
    sessionOptimizationSavings(days: Int = 30, agentId: ID): SessionOptimizationSavings!
    `;

  mutationDefs += `
    setSessionOptimizationSettings(input: SessionOptimizationSettingsInput!): SessionOptimizationSettings!
    `;

  // Chat-list activity: the viewer telling the server "I have this
  // conversation open", which clears the answer-waiting badge. A mutation
  // rather than a generic agent_sessionsUpdateOneById because the timestamp
  // must come from the server clock (see mutations/mark-session-seen.ts).
  mutationDefs += `
    agentSessionMarkSeen(id: ID!): Boolean!
    setChatPinned(id: ID!, pinned: Boolean!): Boolean!
    `;

  // An API key generated and hashed by the backend; `key` is the plaintext,
  // returned this once and stored nowhere (mutations/create-api-key.ts).
  // usersCreateOne stays for clients that hash a key of their own. Only with
  // the users table, whose type the payload returns and on whose pass
  // createMutations registers the resolver.
  if (tables.some((table) => table.name.plural.toLowerCase() === "users")) {
    mutationDefs += `
    apiKeysCreateOne(input: ApiKeyCreateInput!): ApiKeyCreatePayload!
    `;

    modelDefs += `
    input ApiKeyCreateInput {
      name: String!
      scope_mode: String!
      role: String
      agent_ids: JSON
      team: String
      project: String
      super_admin: Boolean
    }
    type ApiKeyCreatePayload {
      item: user!
      key: String!
    }
    `;
  }

  mutationDefs += `
    memoryConflictsScan(contextId: ID!): MemoryConflictScanResult!
    memoryConflictResolve(id: ID!, action: MemoryConflictAction!, keepId: ID, merged: MemoryMergeInput): MemoryConflict!
    memoryConflictSuggestMerge(id: ID!): MemoryMergeSuggestion!
    `;

  modelDefs += `
    type ResolvedStringSetting { value: String, source: String! }
    type ResolvedBoolSetting { value: Boolean, source: String! }
    type ResolvedFloatSetting { value: Float, source: String! }
    type SummaryPreset { prompt_id: ID!, agent_id: ID! }
    type ResolvedPresetSetting { value: [SummaryPreset!]!, source: String! }

    type TranscriptsSettingsInfo {
      botName: ResolvedStringSetting!
      notifyChat: ResolvedBoolSetting!
      recordersMayOverrideBot: ResolvedBoolSetting!
      defaultRightsMode: ResolvedStringSetting!
      summaryPresets: ResolvedPresetSetting!
      videoRetentionHours: ResolvedStringSetting!
      storeVideoLocally: ResolvedBoolSetting!
      monthlyRecordingLimitMinutes: ResolvedStringSetting!
      videoStorageCostPerHour: ResolvedFloatSetting!
      stalePresets: [SummaryPreset!]!
    }

    type SessionOptimizationMeasures { dedupe_search_hits: Boolean!, search_result_cap_enabled: Boolean!, search_result_cap_tokens: Int!, old_tool_outputs_enabled: Boolean!, old_tool_outputs_turns: Int!, utility_model: String! }
    type SessionOptimizationSettings { licensed: Boolean!, enabled: Boolean!, measures: SessionOptimizationMeasures!, capRange: JSON!, turnsRange: JSON! }
    type SessionOptimizationSaving { measure: String!, tokens: Float!, alwaysOn: Boolean! }
    type SessionOptimizationSavings { days: Int!, inputTokens: Float!, savedTokens: Float!, savedShare: Float!, utilityCalls: Int!, energyLowWh: Float!, energyHighWh: Float!, energyTableVersion: Int!, measures: [SessionOptimizationSaving!]! }
    input SessionOptimizationMeasuresInput { dedupe_search_hits: Boolean, search_result_cap_enabled: Boolean, search_result_cap_tokens: Int, old_tool_outputs_enabled: Boolean, old_tool_outputs_turns: Int, utility_model: String }
    input SessionOptimizationSettingsInput { enabled: Boolean, measures: SessionOptimizationMeasuresInput }

    input SummaryPresetInput { prompt_id: ID!, agent_id: ID! }
    input TranscriptsSettingsInput {
      botName: String
      notifyChat: Boolean
      recordersMayOverrideBot: Boolean
      defaultRightsMode: String
      summaryPresets: [SummaryPresetInput!]
      videoRetentionHours: String
      storeVideoLocally: Boolean
      monthlyRecordingLimitMinutes: String
      videoStorageCostPerHour: Float
    }
  `;

  mutationDefs += `
    runEval(id: ID!, test_case_ids: [ID!]): RunEvalReturnPayload
    `;

  mutationDefs += `
    runWorkflow(id: ID!, variables: JSON): RunWorkflowReturnPayload
    `;

  mutationDefs += `
    upsertWorkflowSchedule(workflow: ID!, schedule: String!): WorkflowScheduleReturnPayload
    `;

  mutationDefs += `
    deleteWorkflowSchedule(workflow: ID!): WorkflowScheduleReturnPayload
    `;

  mutationDefs += `
    cancelRoutineRun(id: ID!): RoutineRun
    setRoutineRunWorkStatus(id: ID!, status: String): RoutineRun
    retryRoutineRun(id: ID!): RoutineRun
    deleteRoutineRun(id: ID!): ID
    `;

  mutationDefs += `
    drainQueue(queue: QueueEnum!): JobActionReturnPayload
    `;

  mutationDefs += `
    pauseQueue(queue: QueueEnum!): JobActionReturnPayload
    `;
  mutationDefs += `
    resumeQueue(queue: QueueEnum!): JobActionReturnPayload
    `;

  mutationDefs += `
    deleteJob(queue: QueueEnum!, id: String!): JobActionReturnPayload
    retryJob(queue: QueueEnum!, id: String!, deleteOriginal: Boolean): JobActionReturnPayload
    `;

  mutationDefs += `
    transcriptionJobStart(input: TranscriptionJobStartInput!): transcription_job
    transcriptionJobFinalize(id: ID!, input: TranscriptionJobFinalizeInput!): TranscriptionJobFinalizeResult
    transcriptionJobMarkReviewed(id: ID!, input: TranscriptionJobFinalizeInput!): transcription_job
    transcriptionJobCancel(id: ID!): transcription_job
    meetingBotStart(input: MeetingBotStartInput!): transcription_job
    meetingBotControl(id: ID!, action: MeetingBotAction!, input: MeetingEditInput): transcription_job!
    runTranscriptPostProcessing(id: ID!, prompt_id: ID!, agent_id: ID!): transcription_job
    liveRecordingStart(input: LiveRecordingStartInput!): transcription_job
    liveRecordingStop(id: ID!, input: LiveRecordingStopInput): transcription_job
    `;

  mutationDefs += `
    upsertWorkflowEmailTrigger(workflow: ID!, enabled: Boolean!, config: JSON!): WorkflowTrigger
    deleteWorkflowTrigger(id: ID!): WorkflowTrigger
    regenerateWorkflowTriggerSecret(id: ID!): WorkflowTrigger
    setWorkflowTriggerSigningSecret(id: ID!, enable: Boolean!): WorkflowTrigger
    testFireWorkflowTrigger(id: ID!, contentType: String!, payload: String!): TestFireResult
    `;

  modelDefs += `
    input TranscriptionJobStartInput {
      audio_s3key: String!
      filename: String!
      title: String
      language: String
      num_speakers: Int
      hotwords: [String!]
      project_id: ID
      target_rights_mode: String
      target_rbac_users: [RBACUserInput!]
      target_rbac_roles: [RBACRoleInput!]
      post_processing_prompts: [PostProcessingPromptInput!]
    }

    input TranscriptionJobFinalizeInput {
      title: String
      speakers: JSON!
      project_id: ID
      target_rights_mode: String
      target_rbac_users: [RBACUserInput!]
      target_rbac_roles: [RBACRoleInput!]
      corrected_segments: JSON
    }

    type TranscriptionJobFinalizeResult {
      job: transcription_job!
      item_id: ID!
    }

    enum MeetingBotAction { EDIT CANCEL LEAVE CHECK }
    input MeetingEditInput {
      expectedUpdatedAt: String!
      meeting_url: String!
      join_at: String!
      title: String
      language: String
      project_id: ID
      target_rights_mode: String!
      target_rbac_users: [RBACUserInput!]!
      target_rbac_roles: [RBACRoleInput!]!
      post_processing_prompts: [PostProcessingPromptInput!]!
    }

    input MeetingBotStartInput {
      meeting_url: String!
      join_at: String
      language: String
      title: String
      bot_name: String
      notify_chat: Boolean
      project_id: ID
      target_rights_mode: String
      target_rbac_users: [RBACUserInput!]
      target_rbac_roles: [RBACRoleInput!]
      post_processing_prompts: [PostProcessingPromptInput!]
    }

    input PostProcessingPromptInput {
      prompt_id: ID!
      agent_id: ID!
    }

    input LiveRecordingStartInput {
      title: String
      language: String
      project_id: ID
      target_rights_mode: String
      target_rbac_users: [RBACUserInput!]
      target_rbac_roles: [RBACRoleInput!]
      post_processing_prompts: [PostProcessingPromptInput!]
    }

    input LiveRecordingStopInput {
      audio_s3key: String
      duration_seconds: Float
    }

    type MeetingRecordingUsage {
      enabled: Boolean!
      used_seconds: Float!
      limit_seconds: Float
      percent: Float
      exceeded: Boolean!
    }
  `;

  // Email-triggered routines (spec §6). run_as_role is deliberately not
  // exposed; the signing key is write-only (has_signing_secret flag only).
  modelDefs += `
    type WorkflowTrigger {
      id: ID!
      workflow: ID!
      type: String!
      enabled: Boolean!
      webhook_url: String
      has_webhook: Boolean!
      has_signing_secret: Boolean!
      last_fired_at: Date
      config: JSON!
      run_as_user: Float
      createdAt: Date
      updatedAt: Date
      signing_secret_once: String
    }

    type TestFireResult {
      outcome: String!
      jobResultId: ID
      filteredReason: String
      error: String
    }

  `;

  typeDefs += `
   tools(search: String, category: String, limit: Int, page: Int): ToolPaginationResult
   toolCategories: [String!]!
    `;

  typeDefs += `
   jobs(queue: QueueEnum!, statusses: [JobStateEnum!], page: Int, limit: Int): JobPaginationResult
    `;

  typeDefs += `
   meetingRecordingUsage: MeetingRecordingUsage
    `;

  // On-demand fallback for a job that never got a permanent local copy
  // (RECALL_STORE_VIDEO_LOCALLY off): resolves a fresh signed URL straight
  // from Recall. Expires in ~6h — never cache it client-side.
  typeDefs += `
   recordingVideoUrl(job_id: ID!): String
    `;

  typeDefs += `
   workflowTriggers(workflow: ID!): [WorkflowTrigger!]!
    `;

  modelDefs += `
type RoutineRun {
  id: ID!
  job_id: String
  state: String!
  trigger: String
  trigger_metadata: JSON
  session: String
  workflow: String!
  workflowName: String
  agent: String
  error: JSON
  tries: Float
  createdAt: Date
  updatedAt: Date
  inputTokens: Float
  outputTokens: Float
  costUsd: Float
  work_status: String
  work_status_updated_at: Date
  work_status_updated_by: JSON
}

type RoutineRunPage {
  items: [RoutineRun!]!
  total: Float!
}

type RoutineRunForSession {
  run: RoutineRun!
  work_statuses: JSON!
}
`;

  modelDefs += `
type LiteLLMModel {
  model_name: String!
  upstream_model: String
  active: Boolean
  tags: [String!]
  type: String
  brand: String
  region: String
  max_tokens: Int
  max_input_tokens: Int
  max_output_tokens: Int
  supports_vision: Boolean
  supports_function_calling: Boolean
  supports_pdf_input: Boolean
  supports_audio_input: Boolean
  input_cost_per_million_tokens: Float
  output_cost_per_million_tokens: Float
}
`;

  modelDefs += `
type EmbeddingModelOption {
  model: String!
  dimensionality: Int!
  maxChunkSize: Int!
  maxBatchSize: Int!
}
`;

  // litellmCatalog: returns the list of models LiteLLM is currently configured
  // to expose. Empty array when LiteLLM is off / misconfigured so callers can
  // invoke this unconditionally. Cache lives in the shared catalog module so
  // addProviderFields can use the same data without re-fetching.
  resolvers.Query["litellmCatalog"] = async () => {
    const { fetchLiteLLMCatalog } = await import(
      "@SRC/exulu/litellm/catalog"
    );
    return fetchLiteLLMCatalog();
  };

  // skillRequestReview: what the person reviewing a skill's request actions will approve, and
  // what still waits for whom. Names and states only, never a key value. Null without request
  // actions; an `actionsYaml` that is not valid is an error. `actionsYaml` is a file not saved yet; without it the saved skill's file is read.
  // The skill is named by `skillId` or by `skillName` (exact name; the card before a changing
  // run_skill_action call knows only the name). Given both, they must name the same skill.
  resolvers.Query["skillRequestReview"] = async (_, args, context) => {
    if (!context.user) throw new Error("Authentication required to review a skill's request actions.");
    const byName = typeof args.skillName === "string";
    let skillId: string | undefined;
    if (args.skillId || byName) {
      const skill = await context.db
        .from("skills")
        .where(args.skillId ? { id: args.skillId } : { name: args.skillName })
        .first();
      // Unknown and unreadable look the same: the query must not reveal that a skill exists.
      if (!skill) return null;
      if (byName && skill.name !== args.skillName) return null;
      const { canAccessSkill } = await import("@SRC/skills/skill-access");
      if (!(await canAccessSkill(context.db, skill, "read", context.user))) return null;
      skillId = skill.id;
    }
    const { buildRequestReview } = await import("@EE/invoke-skills/skill-actions/review-summary");
    if (typeof args.actionsYaml === "string") {
      // A file that cannot be used is an error, not "no request actions": the card must not offer approve.
      const { parseActionsYaml } = await import("@EE/invoke-skills/skill-actions/schema");
      const parsed = parseActionsYaml(args.actionsYaml);
      if (!parsed.ok) throw new Error(`actions.yaml is not valid: ${parsed.error}`);
    }
    const { s3SkillFileStore } = await import("@EE/invoke-skills/skill-actions/load");
    return buildRequestReview(context.db, {
      skillId,
      actionsYaml: args.actionsYaml ?? undefined,
      user: context.user,
      store: config?.fileUploads ? s3SkillFileStore(config) : undefined,
    });
  };

  // availableEmbeddingModels: the embedding models declared in
  // config.litellm.yaml, for the context-settings embedder picker. Registered
  // once here (not per context) — same reasoning as litellmCatalog/queues
  // above. Empty array when the config is missing/unreadable so callers can
  // invoke this unconditionally.
  resolvers.Query["availableEmbeddingModels"] = async () => {
    try {
      return parseEmbeddingModels(resolveLiteLLMConfigPath()).map((m) => ({
        model: m.model_name,
        dimensionality: m.dimensionality,
        maxChunkSize: m.maxChunkSize,
        maxBatchSize: m.maxBatchSize,
      }));
    } catch (err) {
      console.warn("[EXULU] Could not read embedding models:", (err as Error).message);
      return [];
    }
  };

  // transcriptsSettings: the workspace-level Transcripts settings object
  // (spec §5), each field resolved database -> env -> code. Shares
  // buildTranscriptsSettingsInfo with the setTranscriptsSettings mutation
  // (src/graphql/mutations/index.ts) so the query and the mutation's return
  // value are built the exact same way.
  resolvers.Query["transcriptsSettings"] = async () => buildTranscriptsSettingsInfo();

  // Readable by any signed-in user: the agent editor prefills its controls from
  // these values and they are not secret. Writing is super_admin + licence.
  resolvers.Query["sessionOptimizationSettings"] = async (_, __, context) => {
    if (!context.user) {
      throw new Error("Authentication required to read the session optimization settings.");
    }
    return buildSessionOptimizationInfo();
  };

  // Super admin only; works unlicensed (the always-on figures are core).
  resolvers.Query["sessionOptimizationSavings"] = async (_, args, context) => {
    if (!context.user) {
      throw new Error("Authentication required to read the session optimization savings.");
    }
    if (!context.user.super_admin) {
      throw new Error("Only a super admin can read the session optimization savings.");
    }
    return readSavings({ days: args.days, agentId: args.agentId ?? undefined });
  };

  resolvers.Query["workflowSchedule"] = async (_, args, context, info) => {
    // Creates a scheduled workflow execution, takes args.workflow (id) args.queue and args.schedule and args.variables

    if (!args.workflow) {
      throw new Error("Workflow template ID is required");
    }

    console.log("[EXULU] /workflows/run/:id", args.id);
    const user = context.user;
    const workflow_template_id = args.workflow;

    const { db } = await postgresClient();

    // Fetch the workflow template
    const workflowTemplate: ExuluWorkflow = await db
      .from("workflow_templates")
      .where({ id: workflow_template_id })
      .first();

    if (!workflowTemplate) {
      throw new Error("Workflow template not found in database.");
    }

    // Check RBAC access to workflow template
    const hasAccessToWorkflowTemplate = await checkRecordAccess(workflowTemplate, "write", user);

    if (!hasAccessToWorkflowTemplate) {
      throw new Error("You don't have access to this workflow template.");
    }

    // Get all variables {variable_name} from the UI Messages
    // Replace them with the values in args.variables
    // If any are missing, throw an error

    // Load the agent instance to validate it exists
    const agent = await exuluApp.get().agent(workflowTemplate.agent);
    if (!agent) {
      throw new Error("Agent instance not found for workflow template.");
    }

    const none = { id: workflow_template_id, schedule: null, next: null, iteration: null };
    const queue = exuluApp
      .get()
      .queues()
      .find((x: ExuluQueueConfig) => x.queue.name === workflowTemplate.queue);
    if (!workflowTemplate.queue || !queue?.queue) {
      return none;
    }
    const found = await readWorkflowSchedule(queue.queue, workflow_template_id);
    return found ? { ...none, ...found } : none;
  };

  // The queues the knowledge pages show: those of the contexts' processors,
  // embedders (hydrated from settings, so read per call) and sources.
  const queueAccessDeps: QueueAccessDeps = {
    globalQueueNames: Object.values(global_queues),
    contextQueueNames: async () => (await resolveContextQueues(contexts ?? [])).names,
  };

  resolvers.Query["queues"] = async () =>
    resolveAvailableQueues(
      () => exuluApp.get().queues(),
      Object.values(global_queues),
    );

  resolvers.Query["queue"] = async (_, args, context, info) => {
    if (!args.queue) {
      throw new Error("Queue name is required");
    }
    await assertQueueAccess({ user: context.user, queue: args.queue, level: "read" }, queueAccessDeps);
    const queue = ExuluQueues.list.get(args.queue);
    if (!queue) {
      throw new Error("Queue not found");
    }
    const config = await queue.use();
    return {
      name: config.queue.name,
      concurrency: {
        worker: config.concurrency?.worker || undefined,
        queue: config.concurrency?.queue || undefined,
      },
      timeoutInSeconds: config.timeoutInSeconds,
      ratelimit: config.ratelimit,
      isMaxed: await config.queue.isMaxed(),
      isPaused: await config.queue.isPaused(),
      jobs: {
        paused: await config.queue.isPaused(),
        completed: await config.queue.getJobCountByTypes("completed"),
        failed: await config.queue.getJobCountByTypes("failed"),
        waiting: await config.queue.getJobCountByTypes("waiting"),
        active: await config.queue.getJobCountByTypes("active"),
        delayed: await config.queue.getJobCountByTypes("delayed"),
      },
    };
  };

  resolvers.Mutation["deleteWorkflowSchedule"] = async (_, args, context, info) => {
    // Creates a scheduled workflow execution, takes args.workflow (id) args.queue and args.schedule and args.variables

    if (!args.workflow) {
      throw new Error("Workflow template ID is required");
    }

    console.log("[EXULU] /workflows/run/:id", args.workflow);
    const user = context.user;
    const workflow_template_id = args.workflow;

    const { db } = await postgresClient();

    // Fetch the workflow template
    const workflowTemplate: ExuluWorkflow = await db
      .from("workflow_templates")
      .where({ id: workflow_template_id })
      .first();

    if (!workflowTemplate) {
      throw new Error("Workflow template not found in database.");
    }

    // Check RBAC access to workflow template
    const hasAccessToWorkflowTemplate = await checkRecordAccess(workflowTemplate, "write", user);

    if (!hasAccessToWorkflowTemplate) {
      throw new Error("You don't have access to this workflow template.");
    }

    // Get all variables {variable_name} from the UI Messages
    // Replace them with the values in args.variables
    // If any are missing, throw an error

    // Load the agent instance to validate it exists
    const agent = await exuluApp.get().agent(workflowTemplate.agent);
    if (!agent) {
      throw new Error("Agent instance not found for workflow template.");
    }

    const queue = exuluApp
      .get()
      .queues()
      .find((x: ExuluQueueConfig) => x.queue.name === workflowTemplate.queue);
    if (!workflowTemplate.queue || !queue?.queue) {
      return { status: "not found" };
    }
    const removed = await removeWorkflowSchedule(queue.queue, workflow_template_id);
    return { status: removed ? "deleted" : "not found" };
  };
  resolvers.Mutation["upsertWorkflowSchedule"] = async (_, args, context, info) => {
    // Creates a scheduled workflow execution, takes args.workflow (id) args.queue and args.schedule and args.variables

    if (!args.workflow) {
      throw new Error("Workflow template ID is required");
    }

    if (!args.schedule) {
      throw new Error("Schedule is required");
    }

    console.log("[EXULU] /workflows/run/:id", args.workflow);
    const user = context.user;
    const workflow_template_id = args.workflow;

    const { db } = await postgresClient();

    // Fetch the workflow template
    const workflowTemplate: ExuluWorkflow = await db
      .from("workflow_templates")
      .where({ id: workflow_template_id })
      .first();

    if (!workflowTemplate) {
      throw new Error("Workflow template not found in database.");
    }

    // Check RBAC access to workflow template
    const hasAccessToWorkflowTemplate = await checkRecordAccess(workflowTemplate, "write", user);

    if (!hasAccessToWorkflowTemplate) {
      throw new Error("You don't have access to this workflow template.");
    }

    // Get all variables {variable_name} from the UI Messages
    // Replace them with the values in args.variables
    // If any are missing, throw an error

    // Load the agent instance to validate it exists
    const agent = await exuluApp.get().agent(workflowTemplate.agent);
    if (!agent) {
      throw new Error("Agent instance not found for workflow template.");
    }

    const jobData: BullMqJobData = {
      label: `Workflow Run ${workflow_template_id}`,
      trigger: "api",
      timeoutInSeconds: 180, // default to 3 minutes
      type: "workflow",
      workflow: workflow_template_id,
      inputs: args.variables,
      user: user.id,
      role: user.role?.id,
      // Runs-view provenance (spec §3.3): fixes the bug where scheduled runs
      // were displayed as "api".
      triggerSource: "schedule",
      triggerMetadata: { cron: args.schedule },
    };

    if (!workflowTemplate.queue) {
      throw new Error("No queue selected for routine (workflow) execution. Routines require a queue.")
    }
    
    const queues: ExuluQueueConfig[] = exuluApp.get().queues();
    const queue = queues.find(x => x.queue.name === workflowTemplate.queue);
  
    if (!queue) {
      throw new Error("Queue " + workflowTemplate.queue + " not found as a registered queue in ExuluApp.")
    }

    if (!queue) {
      throw new Error(
        "Queue not found for id: " +
        workflowTemplate.queue +
        " for workflow template: " +
        workflow_template_id,
      );
    }

    // Verify cron schedule is valid
    if (!cron.isValidCron(args.schedule)) {
      throw new Error("Invalid cron schedule: " + args.schedule);
    }

    // Create jobs every day at 3:15 (am)
    const firstJob = await queue.queue?.upsertJobScheduler(
      workflowScheduleKey(workflow_template_id),
      { pattern: args.schedule },
      {
        name: "my-job-name",
        data: jobData,
        opts: {
          backoff: queue?.backoff,
          attempts: queue?.retries || 3,
          removeOnFail: 200,
        },
      },
    );

    return {
      status: "created",
      job: firstJob.id,
    };
  };

  // --- Email-triggered routines: trigger CRUD + platform inbound config ---
  // workflow_triggers has RBAC:false — access derives from the parent
  // routine (workflow_templates RBAC incl. teams), so load the routine with
  // its rbac rows attached before checkRecordAccess (spec §3.1).
  const loadWorkflowTemplateWithRBAC = async (db: any, workflowId: string) => {
    const workflowTemplate = await db
      .from("workflow_templates")
      .where({ id: workflowId })
      .first();
    if (!workflowTemplate) {
      throw new Error("Workflow template not found in database.");
    }
    workflowTemplate.RBAC = await RBACResolver(
      db,
      "workflow_template",
      workflowTemplate.id,
      workflowTemplate.rights_mode,
    );
    return workflowTemplate;
  };

  const requireWorkflowsWriteRole = (user: any) => {
    if (!user.super_admin && (!user.role || user.role.workflows !== "write")) {
      throw new Error(
        "You don't have permission to manage routine triggers. Required: super_admin or workflows write access.",
      );
    }
  };

  resolvers.Query["workflowTriggers"] = async (_, args, context) => {
    if (!args.workflow) {
      throw new Error("Workflow template ID is required");
    }
    const user = context.user;
    const { db } = await postgresClient();
    const workflowTemplate = await loadWorkflowTemplateWithRBAC(db, args.workflow);
    const hasAccess = await checkRecordAccess(workflowTemplate, "read", user);
    if (!hasAccess) {
      throw new Error("You don't have access to this workflow template.");
    }
    const hasWorkflowsWriteRole = user?.super_admin || user?.role?.workflows === "write";
    const canWrite = hasWorkflowsWriteRole && (await checkRecordAccess(workflowTemplate, "write", user));
    const rows = await db
      .from("workflow_triggers")
      .where({ workflow: args.workflow })
      .orderBy("createdAt", "asc");
    return rows.map((r: WorkflowTriggerRow) => toWorkflowTriggerPayload(r, { canWrite }));
  };

  resolvers.Mutation["upsertWorkflowEmailTrigger"] = async (_, args, context) => {
    if (!args.workflow) {
      throw new Error("Workflow template ID is required");
    }
    const user = context.user;
    requireWorkflowsWriteRole(user);
    const license = checkLicense();
    if (!license["queues"]) {
      throw new Error("Email triggers require the queues entitlement.");
    }

    const { db } = await postgresClient();
    const workflowTemplate = await loadWorkflowTemplateWithRBAC(db, args.workflow);
    const hasAccess = await checkRecordAccess(workflowTemplate, "write", user);
    if (!hasAccess) {
      throw new Error("You don't have access to this workflow template.");
    }

    const validatedConfig = validateEmailTriggerConfig(args.config);

    const existing = await db
      .from("workflow_triggers")
      .where({ workflow: args.workflow, type: "email" })
      .first();
    if (existing) {
      const [updated] = await db
        .from("workflow_triggers")
        .where({ id: existing.id })
        .update({
          enabled: args.enabled,
          config: JSON.stringify(validatedConfig),
          // Re-capture the run identity from the saving admin (spec §3.1).
          run_as_user: user.id,
          run_as_role: user.role?.id ?? null,
          updatedAt: new Date(),
        })
        .returning("*");
      return toWorkflowTriggerPayload(updated, { canWrite: true });
    }

    // Server-generated secret, unique with regenerate-on-collision
    // (max 5 attempts, INSERT is inside the loop — race-safe, spec §3.1).
    const created = await insertTriggerWithSecretRetry(
      async (row) => {
        const [inserted] = await db
          .from("workflow_triggers")
          .insert(row)
          .returning("*");
        return inserted;
      },
      {
        workflow: args.workflow,
        type: "email",
        enabled: args.enabled,
        config: JSON.stringify(validatedConfig),
        run_as_user: user.id,
        run_as_role: user.role?.id ?? null,
        created_by: user.id,
      },
    );
    return toWorkflowTriggerPayload(created, { canWrite: true });
  };

  resolvers.Mutation["deleteWorkflowTrigger"] = async (_, args, context) => {
    if (!args.id) {
      throw new Error("Trigger ID is required");
    }
    const user = context.user;
    requireWorkflowsWriteRole(user);
    const { db } = await postgresClient();
    const trigger = await db.from("workflow_triggers").where({ id: args.id }).first();
    if (!trigger) {
      throw new Error("Workflow trigger not found in database.");
    }
    const workflowTemplate = await loadWorkflowTemplateWithRBAC(db, trigger.workflow);
    const hasAccess = await checkRecordAccess(workflowTemplate, "write", user);
    if (!hasAccess) {
      throw new Error("You don't have access to this workflow template.");
    }
    await db.from("workflow_triggers").where({ id: args.id }).del();
    return toWorkflowTriggerPayload(trigger, { canWrite: true });
  };

  resolvers.Mutation["regenerateWorkflowTriggerSecret"] = async (_, args, context) => {
    const user = context.user;
    requireWorkflowsWriteRole(user);
    const { db } = await postgresClient();
    const trigger = await db.from("workflow_triggers").where({ id: args.id }).first();
    if (!trigger) throw new Error("Trigger not found.");
    const workflowTemplate = await loadWorkflowTemplateWithRBAC(db, trigger.workflow);
    if (!(await checkRecordAccess(workflowTemplate, "write", user))) throw new Error("Access denied.");

    let updated: any;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const rows = await db.from("workflow_triggers").where({ id: args.id })
          .update({ secret: generateTriggerSecret(), updatedAt: new Date().toISOString() }).returning("*");
        updated = rows[0];
        break;
      } catch (err: any) {
        if (err?.code === "23505") continue;
        throw err;
      }
    }
    if (!updated) throw new Error("Could not generate a unique trigger secret.");
    return toWorkflowTriggerPayload(updated, { canWrite: true });
  };

  resolvers.Mutation["setWorkflowTriggerSigningSecret"] = async (_, args, context) => {
    const user = context.user;
    requireWorkflowsWriteRole(user);
    const { db } = await postgresClient();
    const trigger = await db.from("workflow_triggers").where({ id: args.id }).first();
    if (!trigger) throw new Error("Trigger not found.");
    const workflowTemplate = await loadWorkflowTemplateWithRBAC(db, trigger.workflow);
    if (!(await checkRecordAccess(workflowTemplate, "write", user))) throw new Error("Access denied.");

    let once: string | null = null;
    let signingSecret: string | null = null;
    if (args.enable) {
      once = generateSigningSecret();
      signingSecret = encrypt(once);
    }
    const rows = await db.from("workflow_triggers").where({ id: args.id })
      .update({ signing_secret: signingSecret, updatedAt: new Date().toISOString() }).returning("*");
    return toWorkflowTriggerPayload(rows[0], { canWrite: true, signingSecretOnce: once });
  };

  resolvers.Mutation["testFireWorkflowTrigger"] = async (_, args, context) => {
    const user = context.user;
    requireWorkflowsWriteRole(user);
    const { db } = await postgresClient();
    const trigger = await db.from("workflow_triggers").where({ id: args.id }).first();
    if (!trigger) throw new Error("Trigger not found.");
    const workflowTemplate = await loadWorkflowTemplateWithRBAC(db, trigger.workflow);
    if (!(await checkRecordAccess(workflowTemplate, "write", user))) throw new Error("Access denied.");

    const kind = detectPayloadFormat(args.contentType);
    let bytes: Buffer;
    let format: "eml" | "json";
    try {
      if (kind === "multipart") {
        bytes = await extractMultipartMimePart(Buffer.from(args.payload, "latin1"), args.contentType);
        format = "eml";
      } else if (kind === "json") {
        JSON.parse(args.payload); // validate up front for a clean 400-style error
        bytes = Buffer.from(args.payload, "utf8");
        format = "json";
      } else {
        bytes = Buffer.from(args.payload, "latin1");
        format = "eml";
      }
    } catch (err) {
      return { outcome: "error", error: err instanceof Error ? err.message : "bad payload" };
    }

    const ext = format === "json" ? "json" : "eml";
    const fullKey = await uploadFile(
      bytes, `${EMAIL_INBOUND_S3_PREFIX}${randomUUID()}.${ext}`, config,
      { contentType: "application/octet-stream" }, undefined, undefined, true,
    );
    const s3Key = fullKey.slice(fullKey.indexOf("/") + 1);

    const outcome = await handleEmailIntake({ s3Key, triggerId: trigger.id, format }, { config });
    if (outcome.outcome === "fired") return { outcome: "fired", jobResultId: outcome.jobResultId };
    if (outcome.outcome === "filtered") return { outcome: "filtered", filteredReason: outcome.reason };
    if (outcome.outcome === "failed") return { outcome: "error", error: "Payload failed to parse." };
    return { outcome: "dropped" };
  };

  resolvers.Mutation["runWorkflow"] = async (_, args, context, info) => {
    console.log("[EXULU] /workflows/run/:id", args.id);
    const user = context.user;
    const workflow_template_id = args.id;

    const { db } = await postgresClient();

    // Fetch the workflow template
    const workflowTemplate: ExuluWorkflow = await db
      .from("workflow_templates")
      .where({ id: workflow_template_id })
      .first();

    if (!workflowTemplate) {
      throw new Error("Workflow template not found in database.");
    }

    // Check RBAC access to workflow template
    const hasAccessToWorkflowTemplate = await checkRecordAccess(workflowTemplate, "write", user);

    if (!hasAccessToWorkflowTemplate) {
      throw new Error("You don't have access to this workflow template.");
    }

    // Get all variables {variable_name} from the UI Messages
    // Replace them with the values in args.variables
    // If any are missing, throw an error

    // Load the agent instance to validate it exists
    const agent = await exuluApp.get().agent(workflowTemplate.agent);
    if (!agent) {
      throw new Error("Agent instance not found for workflow template.");
    }

    if (!workflowTemplate.queue) {
      throw new Error("No queue selected for routine (workflow) execution. Routines require a queue.")
    }
    
    const queues: ExuluQueueConfig[] = exuluApp.get().queues();
    const queue = queues.find(x => x.queue.name === workflowTemplate.queue);
  
    if (!queue) {
      throw new Error("Queue " + workflowTemplate.queue + " not found as a registered queue in ExuluApp.")
    }

    if (!queue) {
      throw new Error(
        "Queue not found for id: " +
        workflowTemplate.queue +
        " for workflow template: " +
        workflow_template_id,
      );
    }

    const jobData: BullMqJobData = {
      label: `Workflow Run ${workflow_template_id}`,
      trigger: "api",
      timeoutInSeconds: queue?.timeoutInSeconds || 180, // default to 3 minutes
      type: "workflow",
      workflow: workflow_template_id,
      inputs: args.variables,
      user: user.id,
      role: user.role?.id,
      // Runs-view provenance (spec §3.3): UI-initiated runs are "manual",
      // API-key callers are "api".
      triggerSource: user.type === "api" ? "api" : "manual",
    };

    if (queue) {
      const redisId = uuidv4();

      // Create job with type "eval" - worker will handle running agent + creating eval function jobs
      const job = await queue.queue.add("eval_run", jobData, {
        jobId: redisId,
        // Setting it to 3 as a sensible default, as
        // many AI services are quite unstable.
        attempts: queue.retries || 1,
        removeOnComplete: 5000,
        removeOnFail: 10000,
        backoff: queue.backoff || {
          type: "exponential",
          delay: 2000,
        },
      });

      return {
        result: undefined,
        job: job.id,
        metadata: undefined,
      };
    } else {
      console.log("[EXULU] running a workflow directly without queue.", jobData.label);

      const label = `workflow-run-${workflow_template_id}`;

      const jobResult = await db
        .from("job_results")
        .insert({
          job_id: undefined,
          label: label,
          state: "active",
          result: null,
          metadata: {},
          tries: 1,
          type: "workflow",
          workflow: workflow_template_id,
          trigger: jobData.triggerSource ?? null,
          // This path never passes upsertWorkflowRunStart, which gives
          // queued runs the routine's default work status.
          ...(await defaultWorkStatusColumns(db, workflow_template_id)),
        })
        .returning("id");

      const jobResultId = jobResult[0].id;

      try {
        const {
          agent,
          user,
          workflow,
          messages: inputMessages,
        } = await validateWorkflowPayload(jobData);

        // Session-backed (spec §3.4) — but keep the legacy blanket approval:
        // without a queue there is no worker to resume a paused run.
        const sessionId = await createRunSession({
          db,
          workflow: {
            id: workflow.id,
            name: workflow.name,
            agent: workflow.agent,
            rights_mode: workflow.rights_mode,
          },
          userId: user.id,
          title: `${workflow.name} — ${new Date().toISOString()}`,
          trigger: jobData.triggerSource ?? "manual",
          jobResultId,
        });
        await db.from("job_results").where({ id: jobResultId }).update({ session: sessionId });

        const retries = 3;
        let attempts = 0;

        const promise = new Promise<{
          messages: UIMessage[];
          metadata: {
            tokens: {
              totalTokens: number;
              reasoningTokens: number;
              inputTokens: number;
              outputTokens: number;
              cachedInputTokens: number;
            };
            duration: number;
          };
        }>(async (resolve, reject) => {
          while (attempts < retries) {
            try {
              const messages = await processUiMessagesFlow({
                agent,
                inputMessages,
                contexts,
                user,
                tools,
                config,
                variables: args.variables,
                // Tag LLM spend to this routine (direct one-shot path mirrors the queued path).
                routine: { id: workflow.id, name: workflow.name },
                sessionId,
                // Marks tool writes of the work status as the run's own
                // (never overriding a person), not as a chat continuation.
                jobResultId,
                // A tool call the model gets wrong is reported back to it and
                // the step goes on, instead of failing the step and re-running
                // what it had already done (eval-case-session.ts).
                tolerateToolCallErrors: true,
                // A skill action that changes data runs unasked only when the routine's own
                // setting says so; otherwise it is refused, since no worker resumes this run.
                changingActions: changingActionsForRoutine({
                  autoApproveTools: workflow.auto_approve_tools === true,
                  canWaitForApproval: false,
                }),
              });
              resolve(messages);
              break;
            } catch (error: unknown) {
              console.error(
                `[EXULU] error processing UI messages flow for agent ${agent.name} (${agent.id}).`,
                jobData.label,
                {
                  error: error instanceof Error ? error.message : String(error),
                },
              );
              attempts++;
              if (attempts >= retries) {
                reject(error instanceof Error ? error : new Error(String(error)));
              }
              await new Promise((resolve) => setTimeout(() => resolve(true), 2000));
            }
          }
        });

        const result = await promise;
        const messages = result.messages;
        const metadata = {
          messages,
          ...result.metadata,
        };

        await db
          .from("job_results")
          .where({ id: jobResultId })
          .update({
            state: "completed",
            result: JSON.stringify(messages[messages.length - 1]),
            metadata: JSON.stringify(metadata),
          });

        return {
          result: messages[messages.length - 1], // last message
          job: undefined,
          metadata,
        };
      } catch (error: unknown) {
        await db
          .from("job_results")
          .where({ id: jobResultId })
          .update({
            state: "failed",
            error: error instanceof Error ? error.message : String(error),
          });
        console.error(`[EXULU] error running workflow ${workflow_template_id}.`, jobData.label, {
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    }
  };
  // ---- Routine runs API (spec §6) -------------------------------------
  // job_results has no RBAC — access derives from the parent routine:
  // applyAccessControl on workflow_templates also enforces the `workflows`
  // role, then a single indexed query fetches the rows (no per-row N+1).
  const readableRoutines = async (
    db: any,
    user: any,
  ): Promise<Map<string, { id: string; name: string; agent: string }>> => {
    try {
      const rows: { id: string; name: string; agent: string }[] = await applyAccessControl(
        workflowTemplatesSchema,
        db("workflow_templates").select("id", "name", "agent"),
        user,
      );
      return new Map(rows.map((row) => [row.id, row]));
    } catch (err) {
      // Role-less users see zero runs (nav badge polls this).
      if (err instanceof Error && err.message.startsWith("Access control error")) {
        return new Map();
      }
      throw err;
    }
  };

  const loadRoutineRunForWrite = async (db: any, user: any, id: string) => {
    const row = await db.from("job_results").where({ id }).first();
    if (!row || row.type !== "workflow" || !row.workflow) {
      throw new Error("Routine run not found.");
    }
    const routine = await db.from("workflow_templates").where({ id: row.workflow }).first();
    if (!routine) {
      throw new Error("Routine not found for this run.");
    }
    const hasAccess = await checkRecordAccess(routine, "write", user);
    if (!hasAccess) {
      throw new Error("You don't have access to this routine.");
    }
    return { row, routine };
  };

  resolvers.Query["routineRuns"] = async (_, args, context) => {
    const user = context.user;
    const { db } = await postgresClient();

    const routineById = await readableRoutines(db, user);
    let allowedIds = [...routineById.keys()];
    if (args.workflow) {
      allowedIds = allowedIds.filter((id) => id === args.workflow);
    }
    if (allowedIds.length === 0) {
      return { items: [], total: 0 };
    }

    const page = Math.max(1, args.page ?? 1);
    const limit = Math.min(100, Math.max(1, args.limit ?? 20));

    // "Done" is defined per routine, so the open/done split only applies
    // when the list is scoped to one routine.
    const doneKeys =
      args.workflow && typeof args.workStatusOpen === "boolean"
        ? ((await loadRoutineWorkStatusConfig(db, args.workflow))?.config.statuses ?? [])
            .filter((status) => status.done === true)
            .map((status) => status.key)
        : undefined;

    const countRows = await applyRoutineRunFilters(db("job_results"), args, allowedIds, doneKeys).count(
      "* as count",
    );
    const total = Number(countRows[0]?.count ?? 0);

    const rows = await applyRoutineRunFilters(db("job_results"), args, allowedIds, doneKeys)
      .select("job_results.*")
      .orderBy("job_results.createdAt", "desc")
      .offset((page - 1) * limit)
      .limit(limit);

    return {
      items: rows.map((row: any) => mapRoutineRunRow(row, routineById)),
      total,
    };
  };

  // The run behind a chat session, for the work-status control in the chat
  // view. Same visibility as the runs list: null for a run of a routine the
  // caller may not read, and for a session that is not a routine run.
  resolvers.Query["routineRunForSession"] = async (_, args, context) => {
    const { db } = await postgresClient();
    return routineRunForSession(db, args.session, await readableRoutines(db, context.user));
  };

  resolvers.Query["routineRunsNeedingAttentionCount"] = async (_, args, context) => {
    const user = context.user;
    const { db } = await postgresClient();
    const routineById = await readableRoutines(db, user);
    if (routineById.size === 0) {
      return 0;
    }
    const rows = await db("job_results")
      .where({ type: "workflow", state: JOB_STATUS_ENUM.waiting_approval })
      .whereIn("workflow", [...routineById.keys()])
      .count("* as count");
    return Number(rows[0]?.count ?? 0);
  };

  // Manual work status from the runs list: whoever may read the routine's
  // runs may set it (spec 2026-11-16-routine-work-status-design, decision 1).
  resolvers.Mutation["setRoutineRunWorkStatus"] = async (_, args, context) => {
    const user = context.user;
    const { db } = await postgresClient();
    const routineById = await readableRoutines(db, user);
    await setRunWorkStatusManually(db, {
      id: args.id,
      status: args.status ?? null,
      userId: user.id,
      readableRoutineIds: [...routineById.keys()],
    });
    const updated = await db.from("job_results").where({ id: args.id }).first();
    return mapRoutineRunRow(updated, routineById);
  };

  // Reject an invalid work_statuses config before the generic write runs.
  guardRoutineWorkStatusWrites(resolvers.Mutation);

  resolvers.Mutation["cancelRoutineRun"] = async (_, args, context) => {
    const user = context.user;
    const { db } = await postgresClient();
    const { row, routine } = await loadRoutineRunForWrite(db, user, args.id);

    const cancellable: string[] = [
      JOB_STATUS_ENUM.waiting,
      JOB_STATUS_ENUM.active,
      JOB_STATUS_ENUM.waiting_approval,
    ];
    if (!cancellable.includes(row.state)) {
      throw new Error(`Run is in state '${row.state}' and cannot be cancelled.`);
    }

    // Shared cancel path (spec §5.6): CAS to cancelled + best-effort BullMQ
    // job removal + stream-active cleanup — the SAME helper session deletion
    // (postprocessDeletion) uses. A lost CAS race after the check above is a
    // silent no-op (the run reached a terminal state concurrently).
    await cancelRoutineRunRow(db, row, ExuluQueues);

    const updated = await db.from("job_results").where({ id: row.id }).first();
    return mapRoutineRunRow(updated, new Map([[routine.id, routine]]));
  };

  resolvers.Mutation["retryRoutineRun"] = async (_, args, context) => {
    const user = context.user;
    const { db } = await postgresClient();
    const { row, routine } = await loadRoutineRunForWrite(db, user, args.id);

    if (row.state !== JOB_STATUS_ENUM.failed && row.state !== JOB_STATUS_ENUM.cancelled) {
      throw new Error(`Only failed or cancelled runs can be retried (state: '${row.state}').`);
    }

    const runMetadata = parseRunMetadata(row.metadata);
    const queueName =
      typeof runMetadata.queue_name === "string" ? runMetadata.queue_name : undefined;
    const entry = queueName ? ExuluQueues.list.get(queueName) : undefined;
    if (!entry) {
      // Pre-migration rows have no bookkeeping — an honest error beats a guess.
      throw new Error("No queue recorded for this run; it cannot be retried.");
    }
    const queueConfig = await entry.use();

    const moved = await casJobResultState(
      db,
      row.id,
      [JOB_STATUS_ENUM.failed, JOB_STATUS_ENUM.cancelled],
      JOB_STATUS_ENUM.waiting,
    );
    if (!moved) {
      throw new Error("Run state changed concurrently; retry aborted.");
    }
    await db.from("job_results").where({ id: row.id }).update({ error: null });

    const runAs = (runMetadata.run_as ?? {}) as { user?: number; role?: string };
    const jobData: BullMqJobData = {
      label: `Workflow Run ${row.workflow}`,
      trigger: "api",
      timeoutInSeconds: queueConfig.timeoutInSeconds || 180,
      type: "workflow",
      workflow: row.workflow,
      inputs: (runMetadata.inputs as Record<string, unknown>) ?? {},
      user: runAs.user ?? user.id,
      role: runAs.role ?? user.role?.id,
      session: row.session ?? undefined,
      jobResultId: row.id,
      // Resume from the failed step (spec §6) — 0 for runs that never started.
      resumeFromIndex:
        typeof runMetadata.current_step_index === "number" ? runMetadata.current_step_index : 0,
      triggerSource: (row.trigger as BullMqJobData["triggerSource"]) ?? undefined,
      triggerMetadata: row.trigger_metadata ? parseRunMetadata(row.trigger_metadata) : undefined,
    };
    await queueConfig.queue.add("workflow_run", jobData, {
      jobId: uuidv4(),
      attempts: queueConfig.retries || 3,
      removeOnComplete: 5000,
      removeOnFail: 10000,
      backoff: queueConfig.backoff || { type: "exponential", delay: 2000 },
    });

    const updated = await db.from("job_results").where({ id: row.id }).first();
    return mapRoutineRunRow(updated, new Map([[routine.id, routine]]));
  };

  resolvers.Mutation["deleteRoutineRun"] = async (_, args, context) => {
    const user = context.user;
    const { db } = await postgresClient();
    const { row } = await loadRoutineRunForWrite(db, user, args.id);

    if (!TERMINAL_JOB_STATES.includes(row.state)) {
      throw new Error(
        `Run is in state '${row.state}' and cannot be deleted — cancel it first.`,
      );
    }

    await deleteRoutineRunRow(db, row, ExuluQueues);
    return row.id;
  };

  resolvers.Mutation["runEval"] = async (_, args, context, info) => {
    console.log("[EXULU] /evals/run/:id", args.id);

    const user = context.user;
    const eval_run_id = args.id;

    // Check user has evals write access or is super admin
    if (!user.super_admin && (!user.role || user.role.evals !== "write")) {
      throw new Error(
        "You don't have permission to run evals. Required: super_admin or evals write access.",
      );
    }

    const { db } = await postgresClient();

    // Fetch the eval run
    const evalRun: EvalRun = await db.from("eval_runs").where({ id: eval_run_id }).first();
    if (!evalRun) {
      throw new Error("Eval run not found in database.");
    }

    // Check RBAC access to eval run
    const hasAccessToEvalRun = await checkRecordAccess(evalRun, "write", user);
    if (!hasAccessToEvalRun) {
      throw new Error("You don't have access to this eval run.");
    }

    // Get test case IDs and eval function IDs from eval run
    let testCaseIds: string[] = evalRun.test_case_ids
      ? typeof evalRun.test_case_ids === "string"
        ? JSON.parse(evalRun.test_case_ids)
        : evalRun.test_case_ids
      : [];

    const eval_functions = evalRun.eval_functions
      ? typeof evalRun.eval_functions === "string"
        ? JSON.parse(evalRun.eval_functions)
        : evalRun.eval_functions
      : [];

    if (!testCaseIds || testCaseIds.length === 0) {
      throw new Error("No test cases selected for this eval run.");
    }

    if (!eval_functions || eval_functions.length === 0) {
      throw new Error("No eval functions selected for this eval run.");
    }

    if (args.test_case_ids) {
      testCaseIds = testCaseIds.filter((testCase) => args.test_case_ids.includes(testCase));
    }

    console.log("[EXULU] test cases ids filtered", testCaseIds);

    // Fetch test cases
    const testCases = await db.from("test_cases").whereIn("id", testCaseIds);
    if (testCases.length === 0) {
      throw new Error("No test cases found for eval run.");
    }

    // Load the agent instance to validate it exists
    const agent = await exuluApp.get().agent(evalRun.agent_id);
    if (!agent) {
      throw new Error("Agent instance not found for eval run.");
    }

    // Use a general eval queue for the main eval jobs
    const evalQueue = await ExuluQueues.register(
      "eval_runs",
      {
        worker: 1,
        queue: 1,
      },
      1,
    ).use();

    // Create one job per test case
    const jobIds: string[] = [];

    for (const testCase of testCases) {
      const jobData: BullMqJobData = {
        label: `Eval Run ${eval_run_id} - Test Case ${testCase.id}`,
        trigger: "api",
        timeoutInSeconds: evalRun.timeout_in_seconds || 180, // default to 3 minutes
        type: "eval_run",
        eval_run_id,
        eval_run_name: evalRun.name,
        test_case_id: testCase.id,
        test_case_name: testCase.name,
        eval_functions, // Array of eval function IDs - worker will create child jobs for these
        agent_id: evalRun.agent_id,
        inputs: testCase.inputs,
        expected_output: testCase.expected_output,
        expected_tools: testCase.expected_tools,
        expected_knowledge_sources: testCase.expected_knowledge_sources,
        expected_agent_tools: testCase.expected_agent_tools,
        config: evalRun.config,
        scoring_method: evalRun.scoring_method,
        pass_threshold: evalRun.pass_threshold,
        user: user.id,
        role: user.role?.id,
      };

      const redisId = uuidv4();

      // Create job with type "eval" - worker will handle running agent + creating eval function jobs
      const job = await evalQueue.queue.add("eval_run", jobData, {
        jobId: redisId,
        // Setting it to 3 as a sensible default, as
        // many AI services are quite unstable.
        attempts: evalQueue.retries || 1,
        removeOnComplete: 5000,
        removeOnFail: 10000,
        backoff: evalQueue.backoff || {
          type: "exponential",
          delay: 2000,
        },
      });

      jobIds.push(job.id as string);
    }

    const response = {
      jobs: jobIds,
      count: jobIds.length,
    };

    const requestedFields = getRequestedFields(info);
    const mapped = {};
    requestedFields.forEach((field) => {
      mapped[field] = response[field];
    });
    return mapped;
  };

  // Queue/job operations: only for users who may manage the queue (see
  // queue-access.ts). Without this any signed-in user could drain or pause a
  // queue, delete any job, or re-run another user's job as that user.
  Object.assign(resolvers.Mutation, createQueueMutationResolvers({ ...queueAccessDeps, getQueue: (name) => ExuluQueues.list.get(name) }));

  // Authorize the calling user against a transcription_jobs row. Mirrors the
  // checks the auto-CRUD does in createMutations.validateWriteAccess for RBAC
  // tables — required because the three custom transcription mutations bypass
  // the generated CRUD path.
  const assertOwnsTranscriptionJob = async (id: string, context: any) =>
    assertOwnsTranscriptionJobShared(context.db, context.user, id);

  resolvers.Mutation["transcriptionJobStart"] = async (_, args, context) => {
    const { user } = context;
    if (!user) throw new Error("Authentication required");
    if (!transcriptionClient.isConfigured()) {
      throw new Error(
        "TRANSCRIPTION_DISABLED: TRANSCRIPTION_SERVER not set on this server. " +
          "Ask the operator to start a whisper server with `npx @exulu/backend exulu-start-whisper`.",
      );
    }
    return transcriptionService.startJob({
      userId: user.id,
      s3Key: args.input.audio_s3key,
      filename: args.input.filename,
      title: args.input.title,
      language: args.input.language ?? undefined,
      num_speakers: args.input.num_speakers ?? undefined,
      hotwords: args.input.hotwords ?? undefined,
      project_id: args.input.project_id ?? null,
      target_rights_mode: args.input.target_rights_mode ?? null,
      target_rbac_users: args.input.target_rbac_users ?? undefined,
      target_rbac_roles: args.input.target_rbac_roles ?? undefined,
      post_processing_prompts: args.input.post_processing_prompts ?? undefined,
    });
  };

  resolvers.Mutation["transcriptionJobFinalize"] = async (_, args, context) => {
    await assertOwnsTranscriptionJob(args.id, context);
    const { item, row } = await transcriptionService.finalize(args.id, {
      title: args.input.title,
      speakers: args.input.speakers,
      project_id: args.input.project_id ?? null,
      target_rights_mode: args.input.target_rights_mode ?? null,
      target_rbac_users: args.input.target_rbac_users ?? undefined,
      target_rbac_roles: args.input.target_rbac_roles ?? undefined,
      corrected_segments: args.input.corrected_segments,
    });
    return { job: row, item_id: item.id };
  };

  resolvers.Mutation["transcriptionJobMarkReviewed"] = async (_, args, context) => {
    await assertOwnsTranscriptionJob(args.id, context);
    return transcriptionService.markReviewed(args.id, {
      title: args.input.title,
      speakers: args.input.speakers,
      project_id: args.input.project_id ?? null,
      target_rights_mode: args.input.target_rights_mode ?? null,
      target_rbac_users: args.input.target_rbac_users ?? undefined,
      target_rbac_roles: args.input.target_rbac_roles ?? undefined,
      corrected_segments: args.input.corrected_segments,
    });
  };

  resolvers.Mutation["transcriptionJobCancel"] = async (_, args, context) => {
    await assertOwnsTranscriptionJob(args.id, context);
    return transcriptionService.cancelJob(args.id);
  };

  resolvers.Mutation["meetingBotControl"] = (_, args, context) =>
    controlMeeting(context.db, context.user, args);

  resolvers.Mutation["meetingBotStart"] = async (_, args, context) => {
    const { user } = context;
    if (!user) throw new Error("Authentication required");
    if (!recallEnabled()) {
      throw new Error(`RECALL_DISABLED: ${RECALL_NOT_CONFIGURED_MESSAGE}`);
    }
    return recallService.createMeetingBot({
      userId: user.id,
      meeting_url: args.input.meeting_url,
      join_at: args.input.join_at ?? null,
      language: args.input.language ?? null,
      title: args.input.title ?? null,
      bot_name: args.input.bot_name ?? null,
      // null (not false) when the caller omits it: lets resolveBotIdentity
      // fall through to the workspace notifyChat default instead of the
      // per-request value silently pinning it to "off" on every dispatch.
      notify_chat: args.input.notify_chat ?? null,
      project_id: args.input.project_id ?? null,
      target_rights_mode: args.input.target_rights_mode ?? null,
      target_rbac_users: args.input.target_rbac_users ?? undefined,
      target_rbac_roles: args.input.target_rbac_roles ?? undefined,
      post_processing_prompts: args.input.post_processing_prompts ?? undefined,
    });
  };

  resolvers.Mutation["runTranscriptPostProcessing"] = async (_, args, context) => {
    await assertOwnsTranscriptionJob(args.id, context);
    await recallService.runOnePostProcessing(args.id, args.prompt_id, args.agent_id);
    const { db } = context;
    return db.from("transcription_jobs").where({ id: args.id }).first();
  };

  // Live (browser microphone) recordings — spec 2026-09-23. Gate mirrors the
  // composer mic (/transcribe); the frontend hides the mode on the same flag.
  resolvers.Mutation["liveRecordingStart"] = async (_, args, context) => {
    const { user } = context;
    if (!user) throw new Error("Authentication required");
    if (!liveRecordingEnabled()) {
      throw new Error(`LIVE_RECORDING_DISABLED: ${LIVE_RECORDING_DISABLED_MESSAGE}`);
    }
    return liveRecordingService.start({
      userId: user.id,
      title: args.input.title ?? null,
      language: args.input.language ?? null,
      project_id: args.input.project_id ?? null,
      target_rights_mode: args.input.target_rights_mode ?? null,
      target_rbac_users: args.input.target_rbac_users ?? null,
      target_rbac_roles: args.input.target_rbac_roles ?? null,
      post_processing_prompts: args.input.post_processing_prompts ?? null,
    });
  };

  resolvers.Mutation["liveRecordingStop"] = async (_, args, context) => {
    await assertOwnsTranscriptionJob(args.id, context);
    return liveRecordingService.stop(args.id, {
      audio_s3key: args.input?.audio_s3key ?? null,
      duration_seconds: args.input?.duration_seconds ?? null,
    });
  };

  resolvers.Query["meetingRecordingUsage"] = async (_, __, context) => {
    if (!context.user) throw new Error("Authentication required");
    return recallService.getUsage();
  };

  // Authorization mirrors assertOwnsTranscriptionJob above (creator/admin/public
  // only) — the transcription_jobs row is the sole authorization surface here,
  // same as the other custom transcription resolvers in this file. If a saved
  // item's RBAC later grants a non-creator read access to the transcript, this
  // endpoint does not yet honor that broader grant.
  resolvers.Query["recordingVideoUrl"] = async (_, args, context) => {
    await assertOwnsTranscriptionJob(args.job_id, context);
    const { db } = context;
    const row = await db
      .from("transcription_jobs")
      .select(["recall_recording_id"])
      .where({ id: args.job_id })
      .first();
    if (!row?.recall_recording_id) return null;
    return recallService.getRecordingVideoUrl(row.recall_recording_id);
  };

  resolvers.Query["evals"] = async (_, args, context, info) => {
    const requestedFields = getRequestedFields(info);
    return {
      items: evals.map((_eval: ExuluEval) => {
        const object = {};
        requestedFields.forEach((field) => {
          object[field] = _eval[field];
        });
        return object;
      }),
    };
  };

  resolvers.Query["jobs"] = async (_, args, context, info) => {
    if (!args.queue) {
      throw new Error("Queue name is required");
    }
    // Job data carries inputs, user ids and sessions: same rule, read level.
    await assertQueueAccess({ user: context.user, queue: args.queue, level: "read" }, queueAccessDeps);

    const { client } = await getRedisClient();
    if (!client) {
      throw new Error("Redis client not created properly");
    }

    const { jobs, count } = await getJobsByQueueName(
      args.queue,
      args.statusses,
      args.page || 1,
      args.limit || 100,
    );

    const requestedFields = getRequestedFields(info);
    return {
      items: await Promise.all(
        jobs.map(async (job) => {
          const object = {};
          for (const field of requestedFields) {
            if (field === "data") {
              object[field] = job[field];
            } else if (field === "timestamp") {
              object[field] = new Date(job[field]).toISOString();
            } else if (field === "state") {
              object[field] = await job.getState();
            } else {
              object[field] = job[field];
            }
          }
          return object;
        }),
      ),
      pageInfo: {
        pageCount: Math.ceil(count / (args.limit || 100)),
        itemCount: count,
        currentPage: args.page || 1,
        hasPreviousPage: args.page && args.page > 1 ? true : false,
        hasNextPage: args.page && args.page < Math.ceil(count / (args.limit || 100)) ? true : false,
      },
    };
  };

  resolvers.Query["rerankers"] = async (_, args, context, info) => {
    const requestedFields = getRequestedFields(info);
    const models = parseRerankerModels(resolveLiteLLMConfigPath());
    return {
      items: models.map((m) => {
        const full: Record<string, any> = {
          id: m.model_name,
          name: m.model_name,
          description: m.description ?? "",
        };
        const object: Record<string, any> = {};
        requestedFields.forEach((field) => {
          object[field] = full[field];
        });
        return object;
      }),
    };
  };

  resolvers.Query["contexts"] = async (_, args, request, info) => {
    if (!hasKnowledgeReadAccess(request?.user)) return { items: [] };
    const requestedTop = getRequestedFields(info);

    const data = await Promise.all(
      contexts.map(async (context) => {
        let processor: {
          name: string;
          description: string;
          queue?: string;
          trigger: string;
          timeoutInSeconds: number;
          generateEmbeddings: boolean;
        } | null = null;

        if (context.processor) {
          processor = await new Promise(async (resolve, reject) => {
            const config = context.processor?.config;
            const queue = await config?.queue;
            resolve({
              name: context.processor!.name,
              description: context.processor!.description,
              queue: queue?.queue?.name || undefined,
              trigger: context.processor?.config?.trigger || "manual",
              timeoutInSeconds: queue?.timeoutInSeconds || 600,
              generateEmbeddings: context.processor?.config?.generateEmbeddings || false,
            });
          });
        }

        const sources = await Promise.all(
          context.sources.map(async (source) => {
            let queueName: string | undefined = undefined;
            if (source.config) {
              const config = await source.config.queue;
              queueName = config?.queue?.name || undefined;
            }
            return {
              id: source.id,
              name: source.name,
              description: source.description,
              config: {
                schedule: source.config?.schedule,
                queue: queueName,
                retries: source.config?.retries,
                backoff: source.config?.backoff,
                params: source.config?.params,
              },
            };
          }),
        );

        const aggregates = await knowledgeHealth(request.db, context, request.user, requestedTop);

        return {
          id: context.id,
          management: managementFor(context, request?.user),
          ...aggregates,
          name: context.name,
          description: context.description,
          embedder: context.embedder
            ? {
              model: context.embedder.model,
            }
            : undefined,
          slug: "/contexts/" + context.id,
          active: context.active,
          sources,
          processor,
          memoryBase: checkMemoryBase(context),
          fields: contextFieldViews(context),
        };
      }),
    );

    const requestedFields = getRequestedFields(info);
    return {
      items: data.map((context) => {
        const object = {};
        requestedFields.forEach((field) => {
          object[field] = context[field];
        });
        return object;
      }),
    };
  };

  resolvers.Query["contextById"] = async (_, args, context, info) => {
    let data: ExuluContext | undefined = contexts.find((context) => context.id === args.id);

    if (!data || !canReadContext(data, context?.user)) {
      return null;
    }
    let processor: {
      name: string;
      description: string;
      queue?: string;
      trigger: string;
      timeoutInSeconds: number;
      generateEmbeddings: boolean;
    } | null = null;

    if (data.processor) {
      processor = await new Promise(async (resolve, reject) => {
        const config = data.processor?.config;
        const queue = await config?.queue;
        resolve({
          name: data.processor!.name,
          description: data.processor!.description,
          queue: queue?.queue?.name || undefined,
          trigger: data.processor?.config?.trigger || "manual",
          timeoutInSeconds: queue?.timeoutInSeconds || 600,
          generateEmbeddings: data.processor?.config?.generateEmbeddings || false,
        });
      });
    }

    const sources = await Promise.all(
      data.sources.map(async (source) => {
        let queueName: string | undefined = undefined;
        if (source.config) {
          const config = await source.config.queue;
          queueName = config?.queue?.name || undefined;
        }
        return {
          id: source.id,
          name: source.name,
          description: source.description,
          config: {
            schedule: source.config?.schedule,
            queue: queueName,
            retries: source.config?.retries,
            backoff: source.config?.backoff,
            params: source.config?.params,
          },
        };
      }),
    );

    let embedderQueue: ExuluQueueConfig | undefined = undefined;
    if (data.embedder?.queue) {
      embedderQueue = await data.embedder.queue;
    }

    // KB-3/KB-4: compute health aggregates only when selected.
    const aggregates = await knowledgeHealth(context.db, data, context.user, getRequestedFields(info));

    const clean = {
      id: data.id,
      management: managementFor(data, context?.user),
      ...aggregates,
      name: data.name,
      description: data.description,
      embedder: data.embedder
        ? {
          model: data.embedder.model,
          queue: embedderQueue?.queue.name || undefined,
        }
        : undefined,
      slug: "/contexts/" + data.id,
      active: data.active,
      sources,
      processor,
      memoryBase: checkMemoryBase(data),
      fields: contextFieldViews(data),
      configuration: data.configuration,
    };

    const requestedFields = getRequestedFields(info);
    const mapped = {};
    requestedFields.forEach((field) => {
      mapped[field] = clean[field];
    });
    return mapped;
  };

  resolvers.Query["agentAccessPreview"] = (_, args, {db, user}) => agentAccessPreview(db, user, args);

  // Same boundary as personal preference writes. The caller cannot select a
  // user or any additional columns. Object access is checked on resolution.
  resolvers.Query["myWorkspaceFavourites"] = async (_, _args, { db, user }) => {
    if (!user?.id || user.type === "api" || user.via_companion === true) {
      throw new Error("Personal favourites require a signed-in workspace user.");
    }
    const row = await db("users").where({ id: user.id })
      .select("favourite_agents", "favourite_projects", "favourite_artifacts").first();
    if (!row) throw new Error("Workspace user unavailable.");
    return row;
  };

  resolvers.Query["memoryBaseStats"] = async (_, args, context) => {
    // spec §3.3: memory bases are configured on agents, so viewing their
    // stats requires the same agents-read right as viewing the agent itself.
    if (!hasAgentsReadAccess(context.user)) return null;
    const target = contexts.find((c) => c.id === args.contextId);
    if (!target) return null;
    return memoryBaseStats({ context: target, user: context.user, db: context.db });
  };

  resolvers.Query["memoryBaseContributors"] = async (_, args, context) => {
    // Same gate as memoryBaseStats: names of the people who saved into a base
    // are agent configuration, not the `users` directory.
    if (!hasAgentsReadAccess(context.user)) return [];
    const target = contexts.find((c) => c.id === args.contextId);
    if (!target) return [];
    return memoryBaseContributors({ context: target, db: context.db });
  };

  resolvers.Query["memoryNetwork"] = (_, args, request) =>
    memoryNetwork(request.db, contexts.find(c => c.id === args.contextId), request.user);

  resolvers.Query["memoryBases"] = async (_, _args, context) => {
    if (!hasAgentsReadAccess(context.user)) return [];
    return listMemoryBases({ contexts, user: context.user, db: context.db });
  };

  resolvers.Query["memoryAgentCount"] = async (_, _args, context) => {
    if (!hasAgentsReadAccess(context.user)) return 0;
    return countAgents(context.db);
  };

  const memoryContextOf = (id: string) => contexts.find((c) => c.id === id);
  resolvers.Query["memoryUsageByIds"] = async (_, args, context) => {
    if (!hasAgentsReadAccess(context.user) || !memoryContextOf(args.contextId)) return [];
    return memoryUsageByIds({ db: context.db, contextId: args.contextId, ids: args.ids });
  };
  resolvers.Query["memoryUsage"] = async (_, args, context) => {
    if (!hasAgentsReadAccess(context.user) || !memoryContextOf(args.contextId)) return null;
    return memoryUsage({ db: context.db, contextId: args.contextId, memoryId: args.memoryId, limit: args.limit ?? 5, user: context.user });
  };
  resolvers.Query["memoryBaseUsage"] = async (_, args, context) => {
    const target = memoryContextOf(args.contextId);
    if (!hasAgentsReadAccess(context.user) || !target) return null;
    return memoryBaseUsage({ db: context.db, context: target, user: context.user, staleDays: args.staleDays ?? 90 });
  };
  resolvers.Query["memoryBaseUnusedIds"] = async (_, args, context) => {
    const target = memoryContextOf(args.contextId);
    if (!hasAgentsReadAccess(context.user) || !target) return [];
    return memoryBaseUnusedIds({ db: context.db, context: target, mode: args.mode, staleDays: args.staleDays ?? 90 });
  };

  /** The agent whose model backs the scan's judge and the merge suggestion; also carries the spend tags. */
  const firstAgentModel = async (db: any, contextId: string): Promise<{ id: string; name: string; model: string }> => {
    const cols = ["id", "name", "model"];
    const agent =
      (await db("agents").where("memory", contextId).where("active", true).orderBy("createdAt", "asc").select(cols).first()) ??
      (await db("agents").where("memory", contextId).orderBy("createdAt", "asc").select(cols).first());
    if (!agent?.model) throw new Error("No agent with a model uses this memory base; the conflict scan and the merge suggestion need one");
    return { id: String(agent.id), name: String(agent.name ?? ""), model: String(agent.model) };
  };
  resolvers.Query["memoryConflicts"] = async (_, args, context) => {
    const target = memoryContextOf(args.contextId);
    if (!hasAgentsReadAccess(context.user) || !target) return [];
    return memoryConflicts({ db: context.db, context: target });
  };
  resolvers.Query["memoryConflictCounts"] = async (_, args, context) => {
    const target = memoryContextOf(args.contextId);
    if (!hasAgentsReadAccess(context.user) || !target) return null;
    return memoryConflictCounts({ db: context.db, context: target });
  };
  resolvers.Query["memoryConflictsForMemory"] = async (_, args, context) => {
    const target = memoryContextOf(args.contextId);
    if (!hasAgentsReadAccess(context.user) || !target) return null;
    return memoryConflictsForMemory({ db: context.db, context: target, memoryId: args.memoryId });
  };
  resolvers.Mutation["memoryConflictsScan"] = async (_, args, context) => {
    const target = memoryContextOf(args.contextId);
    if (!hasAgentsWriteAccess(context.user) || !target) throw new Error("Not allowed");
    const agent = await firstAgentModel(context.db, target.id);
    const judge = await makeModelJudge({ modelId: agent.model, agent, user: context.user });
    return runScan({ db: context.db, context: target, user: context.user, judge });
  };
  resolvers.Mutation["memoryConflictResolve"] = async (_, args, context) => {
    if (!hasAgentsWriteAccess(context.user)) throw new Error("Not allowed");
    const group = await context.db("memory_conflicts").where({ id: args.id }).first();
    const target = group ? memoryContextOf(group.context) : undefined;
    if (!target) throw new Error("Not allowed");
    await resolveConflict({ db: context.db, context: target, config, user: context.user, id: args.id, action: args.action, keepId: args.keepId, merged: args.merged });
    const row = await context.db("memory_conflicts").where({ id: args.id }).first();
    const hydrated = await hydrateConflictRow(context.db, target, row);
    if (!hydrated) throw new Error(`Conflict ${args.id} has no members to show`);
    return hydrated;
  };
  resolvers.Mutation["memoryConflictSuggestMerge"] = async (_, args, context) => {
    if (!hasAgentsWriteAccess(context.user)) throw new Error("Not allowed");
    const group = await context.db("memory_conflicts").where({ id: args.id }).first();
    const target = group ? memoryContextOf(group.context) : undefined;
    if (!target) throw new Error("Not allowed");
    const agent = await firstAgentModel(context.db, target.id);
    const suggester = await makeMergeSuggester({ modelId: agent.model, agent, user: context.user });
    return suggestMerge({ db: context.db, context: target, id: args.id, suggester });
  };

  // Vector map (3c-1 spec §5). memoryContextOf is reused as-is: despite the
  // name it is just `contexts.find`, and the map serves knowledge bases too.
  // Check access to the workspace before the per-item visibility filters.
  const canViewMap = (base: ExuluContext, user: User) =>
    hasKnowledgeReadAccess(user) || (isMemoryWorkspace(base) && hasAgentsReadAccess(user));
  resolvers.Query["contextMapPoints"] = async (_, args, context) => {
    const target = memoryContextOf(args.contextId);
    if (!target || !canViewMap(target, context.user)) return { points: [], total: 0, sampled: false };
    return contextMapPoints({
      db: context.db, context: target, user: context.user,
      mode: args.mode ?? "DOCUMENTS", groupField: args.groupField, search: args.search,
      // An explicit `limit: null` is legal for a nullable Int; it must mean
      // "the default", not "one point" (ruling 25).
      limit: args.limit ?? POINTS_LIMIT_DEFAULT,
    });
  };
  resolvers.Query["contextMapEdges"] = async (_, args, context) => {
    const target = memoryContextOf(args.contextId);
    if (!target || !canViewMap(target, context.user)) return [];
    return contextMapEdges({
      db: context.db, context: target, user: context.user, nodeId: args.nodeId,
      mode: args.mode ?? "DOCUMENTS", limit: args.limit ?? EDGE_LIMIT_DEFAULT,
    });
  };
  // Counts and labels for the base's regions. Unscoped on purpose - see the
  // resolver's own doc comment; it returns nothing a reader could look up.
  resolvers.Query["contextMapTopics"] = async (_, args, context) => {
    const target = memoryContextOf(args.contextId);
    if (!target || !canViewMap(target, context.user)) return [];
    return contextMapTopics({ db: context.db, context: target });
  };
  // Scoped per item inside the resolver, by applyAccessControl with the
  // "items" prefix, exactly as the points query is.
  resolvers.Query["contextMapItem"] = async (_, args, context) => {
    const target = memoryContextOf(args.contextId);
    if (!target || !canViewMap(target, context.user)) return null;
    return contextMapItem({ db: context.db, context: target, user: context.user, itemId: args.itemId });
  };
  resolvers.Query["contextProjectionStatus"] = async (_, args, context) => {
    const target = memoryContextOf(args.contextId);
    if (!target || !canViewMap(target, context.user)) return null;
    return contextProjectionStatus({ db: context.db, context: target });
  };

  resolvers.Query["tools"] = async (_, args, context, info) => {
    const requestedFields = getRequestedFields(info);
    const { search, category, limit = 100, page = 0 } = args;

    // Get all active agents and add them as tools
    // so agents can call other agents as tools.
    // The Sidekick is never offered as a tool for other agents.
    const instances = (await exuluApp.get().agents()).filter((agent) => !isSidekickAgentId(agent.id));
    let agentTools = await Promise.all(
      instances.map(async (agent: ExuluAgent) => {
        return await createAgentTool(agent.id, contexts)
      }),
    );

    let agenticRetrievalTool: ExuluTool | undefined = undefined;

    const filtered: ExuluTool[] = agentTools.filter((tool) => tool !== null) as ExuluTool[];
    let allTools = [...filtered, ...tools];

    if (contexts?.length) {
      agenticRetrievalTool = createAgenticRetrievalTool({
        contexts: contexts,
        user: context.user,
        role: context.user?.role?.id,
        model: undefined, // irrelevant at this point as we only retrieve the tool information here, not execute it
      });
      if (agenticRetrievalTool) {
        allTools.push(agenticRetrievalTool);
      }
      // Picker entry for per-agent knowledge-base write access. Display-only:
      // getEnabledTools skips this id and the runtime expands the stored entry
      // into per-context create/update tools.
      allTools.push(createKbEditorPickerTool());
      // Same pattern for skill authoring: a config-only picker entry.
      allTools.push(createSkillAuthorPickerTool());
    }
    // Opt-in per agent: a config-only picker entry, offered whether or not any context exists.
    allTools.push(createCreateProjectPickerTool());

    // Apply search filter
    if (search && search.trim()) {
      const searchTerm = search.toLowerCase().trim();
      allTools = allTools.filter(
        (tool) =>
          tool.name?.toLowerCase().includes(searchTerm) ||
          tool.description?.toLowerCase().includes(searchTerm),
      );
    }

    // Apply category filter
    if (category && category.trim()) {
      allTools = allTools.filter((tool) => tool.category === category);
    }

    // Apply pagination
    const total = allTools.length;
    const start = page * limit;
    const end = start + limit;
    const paginatedTools = allTools.slice(start, end);

    return {
      items: paginatedTools.map((tool) => {
        const object = {};
        requestedFields.forEach((field) => {
          object[field] = tool[field];
        });
        return object;
      }),
      total,
      page,
      limit,
    };
  };

  resolvers.Query["toolCategories"] = async () => {
    // Extract unique categories from all tools
    const array = tools
      .map((tool) => tool.category)
      .filter((category) => category && typeof category === "string");
    array.push("contexts");
    array.push("agents");
    return [...new Set(array)].sort();
  };

  resolvers.Query["getUniquePromptTags"] = async (_, args, context, info) => {
    const { db } = context;
    const user = context.user;

    // Find the prompt_library table definition to apply access control
    const promptTable = tables.find((t) => t.name.plural === "prompt_library");
    if (!promptTable) {
      throw new Error("Prompt library table not found");
    }

    // Build query with access control
    let query = db.from("prompt_library").select("tags");
    query = applyAccessControl(promptTable, query, user);

    const results = await query;

    // Extract and flatten all tags
    const allTags: string[] = [];
    for (const row of results) {
      if (row.tags) {
        let tags: string[] = [];
        // Handle both JSON string and array formats
        if (typeof row.tags === "string") {
          try {
            tags = JSON.parse(row.tags);
          } catch {
            // If it's not valid JSON, treat it as a single tag
            tags = [row.tags];
          }
        } else if (Array.isArray(row.tags)) {
          tags = row.tags;
        }

        // Add valid tags to the collection
        tags.forEach((tag) => {
          if (tag && typeof tag === "string" && tag.trim()) {
            allTags.push(tag.trim().toLowerCase());
          }
        });
      }
    }

    // Return unique tags, sorted alphabetically
    return [...new Set(allTags)].sort();
  };

  resolvers.Query["getUniqueSkillTags"] = async (_, args, context, info) => {
    const { db } = context;
    const user = context.user;

    // Find the skills table definition to apply access control
    const skillTable = tables.find((t) => t.name.plural === "skills");
    if (!skillTable) {
      throw new Error("Skills table not found");
    }

    // Build query with access control
    let query = db.from("skills").select("tags");
    query = applyAccessControl(skillTable, query, user);

    const results = await query;

    // Extract and flatten all tags
    const allTags: string[] = [];
    for (const row of results) {
      if (row.tags) {
        let tags: string[] = [];
        // Handle both JSON string and array formats
        if (typeof row.tags === "string") {
          try {
            tags = JSON.parse(row.tags);
          } catch {
            // If it's not valid JSON, treat it as a single tag
            tags = [row.tags];
          }
        } else if (Array.isArray(row.tags)) {
          tags = row.tags;
        }

        // Add valid tags to the collection
        tags.forEach((tag) => {
          if (tag && typeof tag === "string" && tag.trim()) {
            allTags.push(tag.trim().toLowerCase());
          }
        });
      }
    }

    // Return unique tags, sorted alphabetically
    return [...new Set(allTags)].sort();
  };

  modelDefs += `
    type ProviderPaginationResult {
        items: [Provider]!
    }
    `;

  modelDefs += `
    type WorkflowScheduleResult {
        id: String
        schedule: String
        next: Date
        iteration: Int
    }
    `;

  modelDefs += `
    type AvailableQueue {
        name: String!
    }
    `;
  modelDefs += `
    type QueueResult {
        name: String!
        concurrency: QueueConcurrency!
        timeoutInSeconds: Int!
        ratelimit: Int!
        isMaxed: Boolean!
        isPaused: Boolean!
        jobs: QueueJobsCounts
    }
    `;
  modelDefs += `
    type QueueConcurrency {
        worker: Int
        queue: Int
    }
    `;
  modelDefs += `
    type QueueJobsCounts {
        paused: Int!
        completed: Int!
        failed: Int!
        waiting: Int!
        active: Int!
        delayed: Int!
    }
    `;

  modelDefs += `
    type EvalPaginationResult {
    items: [Eval]!
    }
    `;

  modelDefs += `
    type ContextPaginationResult {
    items: [Context]!
    }
    `;

  modelDefs += `
    type RerankerPaginationResult {
    items: [Reranker]!
    }
    `;

  modelDefs += `
    type ToolPaginationResult {
    items: [Tool]!
    total: Int!
    page: Int!
    limit: Int!
    }
    `;

  modelDefs += `
    type JobPaginationResult {
        items: [Job]!
        pageInfo: PageInfo!
    }
    `;

  typeDefs += "}\n";
  mutationDefs += "}\n";

  // genericTypes (generic types used across all tables) is the module-level
  // export above — see its comment for why it is a function and must stay one.
  const fullSDL = typeDefs + mutationDefs + modelDefs + genericTypes();

  // -------------- Create Schema ------------------

  const schema = makeExecutableSchema({
    typeDefs: fullSDL,
    resolvers,
  });

  return schema;
}
