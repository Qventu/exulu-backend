import type { ContextRegistry } from "./managed-contexts";
import { companionAllowedOperations, companionOperationGuard } from "./companion/operation-guard";
import type { User } from "@EXULU_TYPES/models/user";
import { invalidateOwnTokens, invalidateUserTokens } from "./token-invalidation";
import { admitCompanionUser, companionRequestState } from "./companion/request";
import {
  type Express,
  type Request,
  type Response,
  type NextFunction } from "express";
import { channelLinksForExport, afterUserDelete } from "./channels/lifecycle";
import { requestValidators } from "../validators/requests.ts";
import { STATISTICS_TYPE_ENUM,
  type STATISTICS_TYPE } from "@EXULU_TYPES/enums/statistics.ts";
import { postgresClient } from "../postgres/client.ts";
import { exportContentType,
  exportFilename,
  exportMarkdown,
  type ExportFormat } from "./markdown-export.ts";
import express from "express";
import { ApolloServer } from '@apollo/server';
import cors from "cors";
import "reflect-metadata";
import { createSDL } from "@SRC/graphql/schemas/index.ts";
import { setGraphqlSchema } from "@SRC/graphql/in-process";
import { applyFilters } from "@SRC/graphql/resolvers/apply-filters.ts";
import { applyAccessControl, hasKnowledgeReadAccess } from "@SRC/graphql/utilities/access-control.ts";
import type { Knex } from "knex";
import { expressMiddleware } from "@as-integrations/express5";
import { coreSchemas } from "../postgres/core-schema.ts";
import {
  createUppyRoutes,
  uploadFile,
  listS3ObjectsByPrefix,
  copyS3Object,
  deleteS3Object,
  getS3ObjectContent,
  getS3ObjectBytes,
  getS3ObjectEtag,
  getS3ObjectSize,
  getS3SignedUploadUrl,
  getPresignedUrl,
  type S3FileObject,
  } from "../uppy/index.ts";
import { extractBundleToS3,
  extractBundleToVersion,
  BundleValidationError } from "../skills/bundle-extractor.ts";
import { parseSkillFrontmatter } from "../skills/frontmatter.ts";
import { getPdfPreviewBytes,
  PreviewRenderError } from "../sessions/pdf-preview-cache.ts";
import { downloadKeyIntoSandbox } from "../../ee/invoke-skills/create-sandbox.ts";
import { withGlossary } from "../utils/agent-glossary.ts";
import { InMemoryLRUCache } from "@apollo/utils.keyvaluecache";
import bodyParser from "body-parser";
import CryptoJS from "crypto-js";
import OpenAI from "openai";
import fs from "fs";
import { randomUUID } from "node:crypto";
import { type Tracer } from "@opentelemetry/api";
import type { ExuluConfig } from "./app/index.ts";
import { checkRecordAccess } from "@SRC/utils/check-record-access.ts";
import { getEnabledTools } from "@SRC/utils/enabled-tools.ts";
export const REQUEST_SIZE_LIMIT = "50mb";
import JSZip from "jszip";
import { seedBundledSkills } from "../skills/bundled.ts";
import { createIdGenerator, pipeUIMessageStreamToResponse,
  type UIMessage } from "ai";
import type { Project } from "@EXULU_TYPES/models/project";
import cookieParser from "cookie-parser";
import { convertContextToTableDefinition } from "@SRC/graphql/utilities/convert-context-to-table-definition.ts";
import type { ExuluTool } from "./tool.ts";
import { getChunksTableName,
  getTableName,
  type ExuluContext } from "./context.ts";
import type { ExuluEval } from "./evals.ts";
import type { STATISTICS_LABELS } from "@EXULU_TYPES/statistics.ts";
import { updateStatistic } from "./statistics.ts";
import { recordAdoptionDay, type AdoptionSession } from "./adoption";
import { sessionOptimizationLicensed } from "@EE/session-optimization/licence";
import { isSidekickAgentId, isSidekickLicensed, SIDEKICK_AGENT_ID } from "@EE/sidekick/access";
import { parseSidekickContext, sidekickContextPrompt } from "@EE/sidekick/context";
import { sidekickRunGate, sidekickSessionGate } from "@EE/sidekick/gates";
import { resolveSidekickSettings } from "@EE/sidekick/settings";
import { recordLedgerStatistics, snapshotSafely } from "./optimization-ledger.ts";
import { generateStream,
  generateSync,
  saveChat } from "./generate-stream.ts";
import { stripInternalMessageMetadata } from "./internal-message-metadata";
import { generateSuggestions } from "./suggestions.ts";
import { resolveModel,
  ResolveModelError } from "./resolve-model.ts";
import { isLiteLLMEnabled,
  waitForLiteLLMReady,
  LITELLM_UI_PATH } from "./litellm/supervisor.ts";
import { resolveContextWindow } from "./resolve-context-window.ts";
import { mapStreamErrorMessage } from "./context-budget.ts";
import { markStreamActive,
  clearStreamActive,
  isStreamActive } from "./active-streams.ts";
import { persistThroughDisconnect } from "./stream-persistence.ts";
import { isPendingApprovalToolPart } from "./auto-decline-stale-approvals";
import { markSessionGenerating,
  markSessionAnswered,
  markSessionIdle } from "./session-activity.ts";
import { resumeRoutineRunIfWaiting } from "@SRC/exulu/routines/run-state";
import { compactSession,
  CompactionInsufficientError } from "./compact-session.ts";
import { describeRequestError } from "./request-error.ts";
import { messageText, outputSchemaInstructions, readOutputSchema, respondWithOutputSchema } from "./output-schema.ts";
import { persistSyncTurn } from "./sync-turn-persistence.ts";
import { finishTurnMetadata,
  type ChatUIMessage } from "./turn-metadata.ts";
import { recalledMemoriesMetadata } from "./memory/recalled-metadata.ts";
import { claimCheckStreamMetadata } from "./claim-check/finish-metadata.ts";
import { isPublicSurface,
  treatAsGuest } from "./public-surface.ts";
import { changingActionsForChat } from "@EE/invoke-skills/skill-actions/tool";
import { recordMemoryUsage } from "./memory/usage.ts";
import { transcribeAudio,
  TranscriptionError } from "./transcribe.ts";
import { transcriptionClient } from "./transcription/client.ts";
import { registerLiveRecordingChunkRoute } from "./transcription/chunk-route.ts";
import { registerTranscriptExportRoute } from "./transcription/export-route.ts";
import { registerProjectFileRoutes, registerProjectFileRoutesUnconfigured } from "./project-file-routes.ts";
import { listFilesWithOrigin, makeLoadAuthedProject } from "./project-file-handlers.ts";
import { hasProjectAccess } from "./project-access.ts";
import { createPromoteS3, getOriginResolver } from "./project-files-s3.ts";
import { registerViewerIdentityRoutes } from "./viewer-identity-routes.ts";
import { registerExternalShareRoute } from "./companion/external-share-route.ts";
import { registerCompanionStatusRoutes } from "./companion/status-routes.ts";
import { registerToolApiRoutes } from "./tool-api-route.ts";
import { getAuditLogger } from "./audit/logger.ts";
import { emitToolCallAudit } from "./audit/emit-tool-call.ts";
import { extractClientInfo } from "./audit/client-info.ts";
import { buildToolUpload } from "@SRC/templates/tools/tool-upload.ts";
import { registerCreateShareRoute } from "./shared-artifact-create-route.ts";
import { loadUserNames, registerArtifactLibraryRoutes } from "./artifact-library-routes.ts";
import {
  detailsOf,
  isPreviewRequest,
  opensAfterOpen,
  personRef,
  planDetails,
  readVersions,
  userIdOf,
  versionFilename,
  versionsAfterReplace,
} from "./artifact-library.ts";
import { buildToolArtifactsFor } from "@SRC/templates/tools/tool-artifacts.ts";
import { registerClaimCheckRoutes } from "@EE/claim-check/routes";
import { claimCheckRateLimiter } from "@EE/claim-check/rate-limit";
import { runClaimCheck } from "@EE/claim-check/run";
import { makeSecondChance } from "@EE/claim-check/second-chance";
import { pipelineConfigFor } from "@EE/claim-check/agent-config";
import {
  saveClaimCheck as storeClaimCheck,
  listClaimChecks as listStoredClaimChecks,
  findClaimCheck as findStoredClaimCheck,
  } from "./claim-check/store.ts";
import { liveRecordingEnabled,
  liveRecordingService } from "./transcription/live-recording.ts";
import { assertOwnsTranscriptionJob } from "./transcription/authorize.ts";
import { transcriptionService } from "./transcription/service.ts";
import { testSource,
  type TranscriptionSource } from "./transcription/source-test.ts";
import { findLiteLLMModel } from "./litellm/catalog.ts";
import { synthesizeSpeech,
  SpeechError } from "./speech.ts";
import {
  generateImage,
  editImage,
  ImageGenerationError,
  } from "./image-generation.ts";
import {
  parseImageGenerationModels,
  type ImageGenerationModel,
  } from "./litellm/parse-image-models.ts";
import { resolve as resolvePath } from "node:path";
import { RBACResolver } from "@EE/rbac-resolver.ts";
import { hasSessionAccess } from "./session-access.ts";
import { buildTags,
  createTaggedFetch,
  budgetTagFor,
  type BudgetEntityType } from "./tags.ts";
import { tagInfo,
  tagDelete,
  type BudgetDuration } from "./litellm/admin-client.ts";
import { LiteLLMAdminError } from "./litellm/env.ts";
import { isLiteLLMPassthroughPathAllowed } from "./litellm/passthrough-allowlist.ts";
import { checkGatewayAccess } from "./litellm/gateway-access.ts";
import {
  getTagDailyActivity,
  listTagsByPrefix,
  } from "./litellm/activity-client.ts";
import {
  provisionDefaultUserBudget,
  getUserBudgetView,
  getBudgetSettings,
  setBudgetSettings,
  upsertBudget,
  parseResetAt,
  invalidateBudgetCaches,
  type BudgetSettings,
  } from "./litellm/budget-service.ts";
import { getMyUsageView,
  resolveUsageWindow } from "./litellm/usage-view.ts";
import multer from "multer";
import { queues as ExuluQueues,
  global_queues } from "@EE/queues/queues";
import type { BullMqJobData } from "@EE/queues/decorator.ts";
import { redisClient } from "@SRC/redis/client.ts";
import { createRoutineWebhookHandler,
  routineWebhookRateLimitExceeded } from "./email-inbound/webhook.ts";
import { resolveTriggerBySecret } from "./email-inbound/intake.ts";
import { createChannelWebhookHandler,
  channelWebhookRateLimitExceeded } from "./channels/webhook.ts";
import { channelStoreFromRedis, createChannelWebhookDeps } from "./channels/wiring.ts";
import { registerChannelApi } from "./channels/api.ts";
import { enqueueChannelMessage } from "./channels/act.ts";
import { registerChannelQueue } from "./channels/queue.ts";
import { decrypt } from "@SRC/exulu/auth/credential-store.ts";
import { clearSessionCurrentTask } from "./task-description.ts";
import { agentsKeyOperationGuard } from "@SRC/graphql/agents-key-guard.ts";
import { checkApiKeyScope } from "@SRC/utils/check-api-key-scope.ts";
import { exuluApp } from "./app/singleton.ts";
import { checkLicense } from "@EE/entitlements.ts";
import type { ResolvedOptimization } from "@EE/session-optimization/resolve";
import { resolveOptimizationForAgent } from "@EE/session-optimization/settings";
import { utilityModelId, resolveUtilityModel, withUtilityFallback, UTILITY_CALLS_STATISTIC } from "@EE/session-optimization/utility-model";
import { getEnabledSkills } from "@SRC/utils/enabled-skills.ts";
import { refreshSessionSkills } from "@EE/invoke-skills/create-sandbox";
import type { ExuluSkill } from "@EXULU_TYPES/skill.ts";
import { handleOauthCallback } from "./auth/callback-handler.ts";
import { handleCredentialSubmit } from "./auth/submit-handler.ts";
import { openArtifactReviews, submitArtifactReview } from "@EE/sidekick/render-artifact";
import { handleSidekickSecret } from "@EE/sidekick/secret-store";
import { handleSecretBodyParseError } from "./secret-body-errors";
import { handleConnectorList, handleConnectorReviewList } from "@EE/connectors/list-handler";
import { handleCredentialList,
  handleCredentialDelete } from "./auth/manage-handlers.ts";
import { OAUTH_CALLBACK_PATH } from "./auth/flow.ts";
import { recallEnabled,
  recallApiBaseUrl,
  recallApiKey,
  RECALL_NOT_CONFIGURED_MESSAGE } from "./recall/env.ts";
import { verifyRecallRequest } from "./recall/verify.ts";
import { recallService } from "./recall/service.ts";
import { handleRBACUpdate } from "@EE/rbac-update.ts";
import {
  getSharedArtifactByName,
  normalizeS3Key,
  hashSharePassword,
  verifySharePassword,
  isExpired,
  deriveFilename,
  contentHeadersFor,
  publicMetaFor,
  canManageShare,
  validateUpdateInput,
  planShareUpdate,
  readAgentSlots,
  ownsObjectKey,
  teamNamesByIds,
  EXTERNAL_SUPER_ADMIN_ONLY,
  externalAccessCheckApplies,
  mayChangeExternalRelease,
  externalAccessNeedsTeams,
  validateExternalAccessUpdate,
} from "./shared-artifacts.ts";
import { sanitizeFilename } from "./session-files.ts";
import { planAdoptKeys, planAdoptSizeCheck, MAX_ADOPT_UPLOAD_BYTES } from "./session-file-adopt.ts";
import { publicAgentView, evaluateGuestChatAccess } from "./public-agents.ts";
import { agentAllowsGuestFiles, guestFileTooLarge, guestUploadRefusal } from "./guest-session-files.ts";
import {
  extractClientIp,
  guestMessageTooLong,
  guestRateLimitExceeded,
} from "./guest-rate-limit.ts";
import {
  externalRateLimitExceeded,
  isExternalUser,
} from "./external-rate-limit.ts";
import {
  resolveSkillByName,
  canAccessSkill,
  ensureSkillRead,
  ensureSkillWrite,
  filterReadableSkills,
} from "../skills/skill-access.ts";
import {
  BOOTSTRAP_SKILL_MD,
  BOOTSTRAP_CLIENTS_JSON,
  BOOTSTRAP_IMP_SH,
} from "../skills/bootstrap/imp-skills.ts";

const getExuluVersionNumber = async () => {
  try {
    // Load the root package.json file of the project from the process folder
    const path = process.cwd();
    const packageJson = fs.readFileSync(path + "/package.json", "utf8");
    const packageData = JSON.parse(packageJson);
    const exuluVersion = packageData.dependencies["@exulu/backend"];
    console.log(`[EXULU] Installed exulu-backend version: ${exuluVersion}`);
    return exuluVersion;
  } catch (error: any) {
    console.error("Could not find or import package.json:", error.message);
  }
};

const {
  agentsSchema,
  feedbackSchema,
  claimChecksSchema,
  projectsSchema,
  jobResultsSchema,
  testCasesSchema,
  evalSetsSchema,
  evalRunsSchema,
  platformConfigurationsSchema,
  agentSessionsSchema,
  agentMessagesSchema,
  modelsSchema,
  rolesSchema,
  usersSchema,
  skillsSchema,
  variablesSchema,
  workflowTemplatesSchema,
  rbacSchema,
  promptLibrarySchema,
  contextPresetsSchema,
  contextFoldersSchema,
  teamsSchema,
  entityTypeSettingsSchema,
  promptFavoritesSchema,
  statisticsSchema,
  transcriptionJobsSchema,
  sharedArtifactsSchema,
} = coreSchemas.get();

interface GraphqlContext {
  db: Knex;
  req: Request;
  user: User;
}

const buildGraphql = async (
  contexts: ExuluContext[],
  tools: ExuluTool[],
  config: ExuluConfig,
  evals: ExuluEval[],
  registry?: ContextRegistry,
) => {
  const schema = createSDL(
    [
      usersSchema(),
      skillsSchema(),
      rolesSchema(),
      agentsSchema(),
      feedbackSchema(),
      claimChecksSchema(),
      projectsSchema(),
      jobResultsSchema(),
      promptLibrarySchema(),
      contextPresetsSchema(),
      // Knowledge folders (2026-10): UI-only grouping of knowledge contexts
      // for the IMP's folder view. apiWrites: "super_admin" (core-schema.ts)
      // reserves the generic CreateOne/UpdateOne*/RemoveOne*/CopyOneById
      // mutations for super admins; reads stay generic for every
      // authenticated user, same split as sharedArtifactsSchema below.
      contextFoldersSchema(),
      teamsSchema(),
      entityTypeSettingsSchema(),
      promptFavoritesSchema(),
      evalRunsSchema(),
      platformConfigurationsSchema(),
      evalSetsSchema(),
      testCasesSchema(),
      agentSessionsSchema(),
      agentMessagesSchema(),
      modelsSchema(),
      variablesSchema(),
      workflowTemplatesSchema(),
      statisticsSchema(),
      rbacSchema(),
      transcriptionJobsSchema(),
      // Shared artifacts (2026-10): listed and favourited from the IMP's
      // Artifacts page through the generated operations. The table carries
      // RBAC, so the generic access control applies (public, own, shared with
      // me / my role / my team); `password_hash` is hidden and never leaves
      // the resolvers. The bytes still come from /shared-artifacts/:name/content.
      sharedArtifactsSchema(),
    ],
    contexts ?? [],
    tools,
    config,
    evals,
    registry,
  );
  setGraphqlSchema(schema);

  const server = new ApolloServer<GraphqlContext>({
    cache: new InMemoryLRUCache(),
    schema,
    introspection: true,
    plugins: [
      companionOperationGuard(
        companionAllowedOperations((contexts ?? []).map(convertContextToTableDefinition)),
      ),
      // A public key embedded in a web page: only what an embedded chat needs.
      agentsKeyOperationGuard(),
    ],
  });

  await server.start();
  const handle = expressMiddleware(server, {
    context: async ({ req }) => {
      const authenticationResult = await requestValidators.authenticate(req);
      if (!authenticationResult.user?.id) {
        console.error("[EXULU] Authentication failed", authenticationResult);
        throw new Error(authenticationResult.message);
      }
      const { db } = await postgresClient();
      console.log("[EXULU] Graphql call");
      return {
        req,
        db,
        user: admitCompanionUser(
          companionRequestState(req.headers),
          authenticationResult.user,
        ),
      };
    },
  });
  return { server, handle };
};

// One limiter per process, not per request — it tracks in-flight calls and
// per-user windows across the whole server, so it must outlive any single
// request handler closure.
const claimCheckLimiter = claimCheckRateLimiter();

export const createExpressRoutes = async (
  app: Express,
  tools: ExuluTool[],
  contexts: ExuluContext[] | undefined,
  config: ExuluConfig,
  evals: ExuluEval[],
  tracer?: Tracer,
  registry?: ContextRegistry,
): Promise<Express> => {
  // todo make this more secure / configurable
  let corsOptions = {
    origin: "*",
    exposedHeaders: "*",
    allowedHeaders: "*",
    optionsSuccessStatus: 200, // some legacy browsers (IE11, various SmartTVs) choke on 204
  };

  if (tracer) {
    console.log("[EXULU] tracer configured", tracer);
  }

  // Capture the raw body for the routine webhook before the global JSON/urlencoded
  // parsers consume it — the HMAC (spec §4.4) is computed over exact raw bytes.
  app.use("/webhooks/routine", express.raw({ type: () => true, limit: "30mb" }));
  // Same for the WhatsApp channel webhook: Meta signs the raw bytes (X-Hub-Signature-256).
  app.use("/webhooks/whatsapp", express.raw({ type: () => true, limit: "5mb" }));

  // important to set the limit here, otherwise the proxy will
  // fail for large requests such as those from Claude Code
  // Capture the raw request body so the Recall webhook handler can verify the
  // Svix signature against the exact bytes Recall signed (not re-serialized JSON).
  app.use(
    express.json({
      limit: REQUEST_SIZE_LIMIT,
      verify: (req: Request, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
  app.use(cors(corsOptions));
  app.use(bodyParser.urlencoded({ extended: true, limit: REQUEST_SIZE_LIMIT }));
  app.use(bodyParser.json({ limit: REQUEST_SIZE_LIMIT }));
  // Malformed JSON on the routes that receive a secret: a fixed 400, nothing logged.
  app.use(handleSecretBodyParseError);
  app.use(cookieParser());

  // Add exulu-version header to all responses for debugging
  app.use(async (req: Request, res: Response, next: () => void) => {
    const version = await getExuluVersionNumber();
    if (version) {
      res.setHeader("exulu-version", version);
    }
    next();
  });

  // Route-level raw body parser for zip/skill publish payloads.
  const rawZip = express.raw({ type: ["application/zip", "application/octet-stream", "application/x-zip-compressed", "application/x-zip"], limit: "50mb" });

  console.log(`
    ███████╗██╗  ██╗██╗   ██╗██╗      ██╗   ██╗
    ██╔════╝╚██╗██╔╝██║   ██║██║      ██║   ██║
    █████╗   ╚███╔╝ ██║   ██║██║      ██║   ██║
    ██╔══╝   ██╔██╗ ██║   ██║██║      ██║   ██║
    ███████╗██╔╝ ██╗╚██████╔╝███████╗╚██████╔╝
    ╚══════╝╚═╝  ╚═╝ ╚═════╝ ╚══════╝ ╚═════╝
    Intelligence Management Platform - Server

    `);

  // Each schema generation captures its own context snapshot. Build and
  // start its replacement before routing any requests to it.
  let graphql = await buildGraphql([...(contexts ?? [])], tools, config, evals, registry);
  if (registry) {
    registry.onChange = async (next) => {
      const replacement = await buildGraphql(next, tools, config, evals, registry);
      const previous = graphql;
      graphql = replacement;
      await previous.server.stop();
    };
    // Refresh before Apollo validates the operation, including on replicas
    // that did not handle the create/update request.
    app.use(["/graphql", "/agents", "/contexts", "/mcp", "/tools", "/test"], async (_req, _res, next) => {
      if (registry.enabled) await registry.refresh((await postgresClient()).db);
      next();
    });
  }
  app.use(
    "/graphql",
    cors(corsOptions),
    express.json({ limit: REQUEST_SIZE_LIMIT }),
    (req, res, next) => graphql.handle(req, res, next),
  );

  // Completes the OAuth flow for oauth-enabled ExuluTools. Unauthenticated by
  // design: the user lands here from the provider's redirect, and their
  // identity comes from the encrypted state parameter.
  app.get(OAUTH_CALLBACK_PATH, handleOauthCallback);

  // Submits user_credentials for a user_credentials-enabled ExuluTool. Requires
  // an authenticated session; the handler cross-checks session userId vs nonce userId.
  app.post("/credentials/submit", handleCredentialSubmit);

  // Stores an API key typed into the Sidekick's secure card (sidekick_request_secret).
  // The key never passes through the model; the handler logs nothing from the body.
  app.post("/sidekick/secret", handleSidekickSecret);

  // Only the tab holding the turn’s one-time request can answer a pending capture.
  app.post("/sidekick/artifacts/capture/:id", async (req: Request, res: Response) => {
    const { user } = await requestValidators.authenticate(req);
    if (!user?.id || isPublicSurface(req)) {
      res.sendStatus(401);
      return;
    }
    const accepted = submitArtifactReview(user.id, req.get("session") ?? "", String(req.params.id), req.body);
    res.sendStatus(accepted ? 204 : 404);
  });

  // Lists the caller's stored tool credentials — metadata only, values are
  // never returned. Backs the /settings Connections section.
  app.get("/credentials", handleCredentialList);

  // What an ordinary signed-in person may know about connectors (names, reviewed tools, own connection).
  app.get("/connectors", handleConnectorList);
  app.get("/connectors/review-list", handleConnectorReviewList);

  // Revokes the caller's stored credentials for one provider. Idempotent;
  // the next tool use re-prompts the credential form in chat.
  app.delete("/credentials/:provider", handleCredentialDelete);

  app.post("/test", async (req: Request, res: Response) => {
    const { user } = await requestValidators.authenticate(req);
    if (!user || !hasKnowledgeReadAccess(user)) {
      res.status(user ? 403 : 401).json({ message: "Knowledge read access required." });
      return;
    }
    const { item_name, context_id } = req.body;
    let itemFilters: any = [];
    if (item_name) {
      itemFilters.push({ name: { contains: item_name } });
    }

    const { db } = await postgresClient();

    let itemsQuery = db(getTableName(context_id) + " as items").select([
      "items.id as item_id",
      "items.name as item_name",
      "items.external_id as item_external_id",
      db.raw('items."updatedAt" as item_updated_at'),
      db.raw('items."createdAt" as item_created_at'),
    ]);

    const limit = 10;
    itemsQuery = itemsQuery.limit(limit);

    const ctx = contexts?.find((ctx) => ctx.id === context_id);

    if (!ctx) {
      res.status(400).json({
        message: "Context not found.",
      });
      return;
    }

    const tableDefinition = convertContextToTableDefinition(ctx);
    itemsQuery = applyFilters(itemsQuery, itemFilters || [], tableDefinition, "items");
    itemsQuery = applyAccessControl(tableDefinition, itemsQuery, user, "items");

    const items = await itemsQuery;

    const formattedResults: any[] = await Promise.all(
      items.map(async (item) => {
        const chunksTable = getChunksTableName(ctx?.id || "");
        console.log("[EXULU] chunksTable", chunksTable);
        if (!item.item_id) {
          console.error("[EXULU] Item id is required to get chunks.", item);
          throw new Error("Item id is required to get chunks.");
        }
        const chunks: any[] = await db
          .from(chunksTable)
          .select(["id", "source", "metadata"])
          .where("source", item.item_id)
          .limit(1);

        if (!chunks || !chunks[0]) {
          console.error("[EXULU] No chunks found for item.", item);
          return null;
        }

        console.log("[EXULU] chunks found for item.", chunks);
        return {
          item_name: item.name,
          item_id: item.id,
          context: ctx?.id || "",
          chunk_id: chunks[0].id,
          chunk_index: 1,
          chunk_content: undefined,
          metadata: chunks[0].metadata,
        };
      }),
    );

    res.json({
      items: formattedResults.filter((result) => result !== null),
    });
  });

  // Recall.ai webhook endpoint. Configured in the Recall dashboard as
  // PUBLIC_API_BASE_URL/recall/webhooks, subscribed to bot.*, recording.done,
  // recording.failed, transcript.done, transcript.failed.
  //
  // Per RECALL-AI.AGENT.md: verify the signature against the raw body, ACK
  // immediately with 2xx, then process the payload asynchronously so Recall
  // never times out and retries.
  //
  // Design doc: docs/superpowers/specs/2026-06-19-recall-meeting-recording-design.md
  app.post("/recall/webhooks", async (req: Request, res: Response) => {
    if (!recallEnabled()) {
      res.status(503).json({ detail: RECALL_NOT_CONFIGURED_MESSAGE });
      return;
    }

    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    const verification = verifyRecallRequest(
      req.headers as Record<string, string | string[] | undefined>,
      rawBody ?? JSON.stringify(req.body ?? {}),
    );
    if (!verification.ok) {
      // Log the rejected request + body for debugging, but never process it.
      console.warn(
        `[EXULU-RECALL] webhook rejected (${verification.reason})`,
        JSON.stringify(req.body ?? {}),
      );
      res.status(401).json({ detail: "invalid signature" });
      return;
    }

    // ACK first; process in the background. Recall never redelivers an ACKed
    // event, so a crash mid-processing loses it — the reconcile loop
    // (recallService.reconcileOnce) re-drives stuck jobs from Recall's state.
    const event = req.body;
    res.status(200).json({ ok: true });
    void recallService.handleWebhookEvent(event).catch((err) => {
      console.error("[EXULU-RECALL] webhook processing failed", err);
    });
  });

  // Generic routine inbound webhook (spec §4). The secret in the path both
  // routes and authorizes; raw bytes were captured by the early express.raw
  // middleware. Durability ordering lives in createRoutineWebhookHandler.
  const routineWebhookHandler = createRoutineWebhookHandler({
    licensedForQueues: () => checkLicense()["queues"] === true,
    getDb: async () => (await postgresClient()).db,
    getRedis: async () => (await redisClient()).client,
    resolveTrigger: async (db, secret) => resolveTriggerBySecret(db, secret),
    decryptSigningSecret: (encrypted) => decrypt(encrypted),
    putRawPayload: async (key, body) => {
      const fullKey = await uploadFile(
        body, key, config, { contentType: "application/octet-stream" }, undefined, undefined, true,
      );
      return fullKey.slice(fullKey.indexOf("/") + 1);
    },
    enqueueIntake: async (payload) => {
      const queue = await ExuluQueues.register(global_queues.email_intake, { worker: 2, queue: 5 }, 5, 300).use();
      const jobData: BullMqJobData = {
        label: "Routine webhook intake",
        type: "email_intake",
        trigger: "api",
        timeoutInSeconds: 300,
        inputs: payload,
      };
      await queue.queue.add("email-intake", jobData, {
        jobId: randomUUID(),
        attempts: 3,
        removeOnComplete: 5000,
        removeOnFail: 10000,
        backoff: { type: "exponential", delay: 5000 },
      });
    },
    stampLastFiredAt: async (db, triggerId) =>
      db.from("workflow_triggers").where({ id: triggerId }).update({ last_fired_at: new Date().toISOString() }),
    rateLimitExceeded: routineWebhookRateLimitExceeded,
  });
  app.post("/webhooks/routine/:secret", routineWebhookHandler);

  // WhatsApp channel webhook (channel spec §5.2). Public: authenticity comes from Meta's
  // signature, checked by the SDK over the raw bytes captured by the early express.raw.
  const channelWebhookHandler = createChannelWebhookHandler(
    createChannelWebhookDeps({
      entitled: () => {
        const license = checkLicense();
        return license["channels"] === true && license["queues"] === true;
      },
      rateLimitExceeded: () => channelWebhookRateLimitExceeded(),
      getDb: async () => (await postgresClient()).db,
      getRedis: async () => (await redisClient()).client,
      loadAgent: (id) => exuluApp.get().agent(id),
      enqueue: async (job) => enqueueChannelMessage((await registerChannelQueue().use()).queue, job),
    }),
  );
  app.get("/webhooks/whatsapp/:channelId", channelWebhookHandler);
  app.post("/webhooks/whatsapp/:channelId", channelWebhookHandler);

  // Ping route that can be used to check if the request
  // is authenticated and the server is running.
  app.get("/ping", async (req: Request, res: Response) => {
    const authenticationResult = await requestValidators.authenticate(req);
    if (!authenticationResult.user?.id) {
      res.status(200).json({
        authenticated: false,
      });
      return;
    }
    res.status(200).json({
      authenticated: true,
    });
  });

  app.get("/theme", async (req: Request, res: Response) => {
    const license = checkLicense();
    if (!license["custom-branding"]) {
      console.warn("[EXULU] You are not licensed to use custom branding so cannot fetch theme config.");
      res.status(200).json({
        theme: {
          light: {},
          dark: {},
        },
      });
      return;
    }
    const { db } = await postgresClient();
    const themeConfig = await db
      .from("platform_configurations")
      .where({ config_key: "theme_config" })
      .first();
    if (!themeConfig) {
      res.status(200).json({
        theme: {
          light: {},
          dark: {},
        },
      });
      return;
    }
    res.status(200).json({
      theme: themeConfig.config_value,
    });
  });

  // Route exposes some parts of the ExuluApp instance config options
  // via API so the frontend can show UI messages based on what is
  // enabled, for example if workers are disabled, a message is shown
  // on the evals page that they need to be configured before running evals.
  app.get("/config", async (req: Request, res: Response) => {
    res.status(200).json({
      authMode: process.env.AUTH_MODE as "password" | "otp",
      entitlements: checkLicense(),
      MCP: {
        enabled: config?.MCP.enabled,
      },
      telemetry: {
        enabled: config?.telemetry?.enabled,
      },
      fileUploads: {
        s3endpoint: config?.fileUploads?.s3endpoint,
      },
      workers: {
        telemetry: {
          enabled: config?.workers?.telemetry?.enabled,
        },
        redisHost: process.env.REDIS_HOST,
        enabled: config?.workers?.enabled,
      },
      liteLLM: {
        enabled: process.env.EXULU_USE_LITELLM === "true",
      },
      recall: {
        enabled: recallEnabled(),
      },
      // Whisper upload transcription (TRANSCRIPTION_SERVER). The Transcripts
      // page gates its "Upload a file" mode on this — previously it was gated
      // on the composer-mic flag and showed an upload mode that could not work.
      whisper: {
        enabled: transcriptionClient.isConfigured(),
      },
      // The built-in Sidekick: whether the licence includes it, the model a
      // new Sidekick session preselects, and its agent id.
      sidekick: {
        enabled: isSidekickLicensed(),
        recommendedModel: isSidekickLicensed() ? (await resolveSidekickSettings(config)).recommendedModel : null,
        agentId: SIDEKICK_AGENT_ID,
      },
    });
  });

  const registerAgentRunRoute = (slug: string) => {
    app.post(slug + "/:instance", async (req: Request, res: Response) => {
      console.log("[EXULU] POST " + slug + "/:instance", req.body);

      const headers: {
        stream: boolean;
        user: string | null;
        session: string | null;
      } = {
        stream: (req.headers["stream"] as string) === "true" || false,
        user: (req.headers["user"] as string) || null,
        session: (req.headers["session"] as string) || null,
      };

      const instance = req.params.instance;
      if (!instance) {
        res.status(400).json({
          message: "Missing instance in request.",
        });
        return;
      }

      const { db } = await postgresClient();

      const agent = await exuluApp.get().agent(instance);

      if (!agent) {
        res.status(404).json({
          message: "Agent with id " + instance + " not found.",
        });
        return;
      }

      const requestValidationResult = requestValidators.agents(req);

      if (requestValidationResult.error) {
        res
          .status(requestValidationResult.code || 500)
          .json({ detail: `${requestValidationResult.message}` });
        return;
      }

      console.log("[EXULU] agent.rights_mode", agent.rights_mode);
      const authenticationResult = await requestValidators.authenticate(req);
      const user = authenticationResult.user;

      // The Sidekick (ee/sidekick/gates.ts): only for users who may use it,
      // never on the public surface, and always with a model. Before the
      // guest gate, because a code agent defaults to public access.
      const sidekickGate = sidekickRunGate({
        agentId: agent.id,
        user,
        publicSurface: isPublicSurface(req),
        overrideModelId: req.headers["x-exulu-model-override"] as string | undefined,
        recommendedModel: isSidekickAgentId(agent.id)
          ? ((await resolveSidekickSettings(config)).recommendedModel ?? undefined)
          : undefined,
      });
      if (!sidekickGate.ok) {
        res.status(sidekickGate.status).json({ detail: sidekickGate.detail });
        return;
      }

      // Anonymous guest traffic: per-IP rate limits + message caps (§3.5).
      // Authenticated external-role users: per-user rate limit instead (no
      // message caps — those exist to bound cost from anonymous drive-bys).
      // Both run BEFORE the password gate so every attempt (including failed
      // password guesses) consumes limiter budget — prevents bcrypt oracle.
      if (!user?.id) {
        const ip = extractClientIp(req as any);
        if (guestRateLimitExceeded(ip)) {
          res.status(429).json({ detail: "Too many requests. Try again later." });
          return;
        }
        if (guestMessageTooLong(req.body)) {
          res.status(413).json({ detail: "Message too long." });
          return;
        }
      } else if (isExternalUser(user)) {
        if (externalRateLimitExceeded(String(user.id))) {
          res.status(429).json({ detail: "Too many requests. Try again later." });
          return;
        }
      }

      // Guest access (spec §3.4): run-only gate. Covers legacy
      // rights_mode=public for anonymous callers and all guest_access modes.
      const guestGate = await evaluateGuestChatAccess(
        agent,
        user?.id,
        req.headers["x-guest-password"] as string | undefined,
      );

      if (!user?.id && !guestGate.allowed) {
        res
          .status(guestGate.status)
          .json({ detail: guestGate.message });
        return;
      }

      // API key scope check — early reject for agents-scoped keys with a clear message.
      const scopeCheck = checkApiKeyScope(user, instance);
      if (!scopeCheck.allowed) {
        res.status(scopeCheck.code).json({ detail: scopeCheck.reason });
        return;
      }

      const hasAccessToAgent =
        guestGate.allowed || (await checkRecordAccess(agent, "read", user));

      if (!hasAccessToAgent) {
        res.status(401).json({
          message: "You don't have access to this agent.",
        });
        return;
      }

      let adoptionSession: AdoptionSession | undefined;
      if (headers.session) {
        // Check session RBAC
        const session = await db
          .from("agent_sessions")
          .where({
            id: headers.session,
          })
          .first();
        let hasAccessToSession = await checkRecordAccess(session, "write", user);
        if (!hasAccessToSession) {
          res.status(401).json({
            message: "You don't have access to this session.",
          });
          return;
        }
        // A Sidekick turn needs a Sidekick session, and a Sidekick session
        // cannot be continued by another agent (ee/sidekick/gates.ts).
        const sidekickSession = sidekickSessionGate({ agentId: agent.id, sessionAgentId: session?.agent, hasSession: true });
        if (!sidekickSession.ok) {
          res.status(sidekickSession.status).json({ detail: sidekickSession.detail });
          return;
        }
        // Tools can attach a project during generation. Attribute only future
        // requests to it, preserving the authorized scope of this request.
        adoptionSession = session;
      }

      console.log(
        "[EXULU] agent tools",
        agent.tools?.map((x) => x.name + " (" + x.id + ")"),
      );

      const disabledTools = req.body.disabledTools ? req.body.disabledTools : [];
      const disabledSkills = req.body.disabledSkills ? req.body.disabledSkills : [];

      let enabledSkills: ExuluSkill[] = await getEnabledSkills(
        agent,
        disabledSkills,
      );

      let enabledTools: ExuluTool[] = await getEnabledTools(
        agent,
        tools,
        contexts || [],
        disabledTools,
        user,
      );

      const overrideModelId = req.headers["x-exulu-model-override"] as string | undefined;
      const modelId = sidekickGate.modelId ?? overrideModelId ?? agent.model;
      if (!modelId) {
        res.status(400).json({
          message: `Agent ${agent.name} (${agent.id}) has no model configured.`,
        });
        return;
      }
      // Where the user is in the app, sent by the Sidekick panel; read for the
      // Sidekick only and added to this turn's instructions.
      const sidekickContext =
        isSidekickAgentId(agent.id) ? parseSidekickContext(req.body?.sidekickContext) : undefined;
      const sidekickPrompt = sidekickContextPrompt(sidekickContext);

      let resolved: Awaited<ReturnType<typeof resolveModel>>;
      try {
        resolved = await resolveModel({
          modelId,
          user,
          agent: agent,
        });
      } catch (err) {
        if (err instanceof ResolveModelError) {
          const status = err.code === "MODEL_FORBIDDEN" ? 403 : 400;
          res.status(status).json({ message: err.message, code: err.code });
          return;
        }
        throw err;
      }
      const resolvedLanguageModel = resolved.languageModel;
      const resolvedModelId = resolved.model.id;
      const contextWindow = await resolveContextWindow({
        modelId: resolved.model.id
      });
      // Output schema (design 2026-11-26): refused before any model work when
      // it is unusable or combined with streaming.
      const outputSchemaRequest = readOutputSchema(req.body?.outputSchema, headers.stream);
      if (outputSchemaRequest.error) {
        res.status(400).json(outputSchemaRequest.error);
        return;
      }
      const outputSchema = outputSchemaRequest.schema;

      // todo add authentication based on thread id to guarantee privacy
      // todo validate req.body data structure
      if (!!headers.stream) {
        const statistics = {
          label: agent.name,
          trigger: "agent" as STATISTICS_LABELS,
        };

        let previousMessages: UIMessage[] = [];
        let message: UIMessage | undefined;
        if (!req.body.message && !headers.session && req.body.messages) {
          message = req.body.messages[req.body.messages.length - 1];
          previousMessages = req.body.messages.slice(0, -1);
        } else {
          message = req.body.message;
        }

        const approvedTools = req.body.approvedTools
          ? typeof req.body.approvedTools === "string"
            ? JSON.parse(req.body.approvedTools)
            : req.body.approvedTools
          : [];

        // Support custom instructions from the request body
        const customInstructions = req.body.customInstructions
          ? typeof req.body.customInstructions === "string"
            ? req.body.customInstructions
            : JSON.stringify(req.body.customInstructions)
          : "";

        const glossaryInstructions = withGlossary(
          customInstructions ? `${agent.instructions}\n\n${customInstructions}` : agent.instructions,
          agent.tools,
        );
        const instructions = sidekickPrompt ? `${glossaryInstructions}\n\n${sidekickPrompt}` : glossaryInstructions;

        if (headers.session) markStreamActive(headers.session as string);
        // The chat list shows this conversation as working from here on.
        // Not awaited — a badge must never delay an answer.
        void markSessionGenerating(db, headers.session as string);
        const turnStartedAt = Date.now();
        // Once per turn. A failure here must never fail the turn: fall back to off.
        const optimization: ResolvedOptimization = await resolveOptimizationForAgent(agent);
        // Only a signed-in, authorized Sidekick tab can receive a capture.
        let reviews: ReturnType<typeof openArtifactReviews> | undefined;
        if (isSidekickAgentId(agent.id) && user?.id && typeof headers.session === "string" &&
            headers.session && req.body.artifactCapture === "canvas-v1" && !res.destroyed) {
          const disconnect = new AbortController();
          res.once("close", () => disconnect.abort());
          reviews = openArtifactReviews(req, user.id, headers.session, disconnect.signal);
        }
        let result: Awaited<ReturnType<typeof generateStream>>;
        try {
          const catalogEntry = await findLiteLLMModel(resolvedModelId);
          result = await generateStream({
            contexts: contexts,
            agent: agent,
            user,
            instructions: instructions,
            session: headers.session as string,
            message,
            previousMessages,
            currentTools: enabledTools,
            currentSkills: enabledSkills,
            approvedTools: approvedTools,
            allExuluTools: tools,
            languageModel: resolvedLanguageModel,
            toolConfigs: agent.tools,
            exuluConfig: config,
            req: req,
            contextWindow,
            disabledTools,
            sidekickContext,
            // A signed-in person on the app can approve a skill action that changes data;
            // a guest or a public-surface request cannot, so it is refused there.
            changingActions: changingActionsForChat(req, user),
            // A person is looking at this chat and can press a Connect button.
            canAnswerCards: true,
            // A Claude model behind a neutral name gets cache markers too (cache-markers.ts).
            modelProvider: catalogEntry?.provider ?? undefined,
            modelUpstream: catalogEntry?.upstream_model ?? undefined,
            optimization,
          });
        } catch (err) {
          if (headers.session) clearStreamActive(headers.session as string);
          // Nothing was produced, so the row goes quiet rather than promising
          // an answer that does not exist.
          void markSessionIdle(db, headers.session as string);
          // Rethrowing here rendered Express' HTML error page in the chat UI. Answer
          // with a status + plain-text body the AI SDK transport surfaces as err.message.
          console.error(
            "[EXULU] chat request failed before streaming.",
            err instanceof Error ? err.message.slice(0, 500) : err,
          );
          const { status, body } = describeRequestError(err);
          res.status(status).send(body);
          return;
        }

        // The claim-check fragment needs the turn's retrieval tool results,
        // but `messageMetadata`'s `finish` branch only ever receives the
        // `finish` stream part itself (no message/parts access), and onFinish
        // (which does get the assembled responseMessage) only fires AFTER
        // that `finish` part — and its metadata — has already been sent to
        // the client. So the handler below accumulates each retrieval call's
        // FINAL (non-preliminary) result as it streams past, and emits the
        // fragment when `finish` arrives. One function, with its own tests:
        // see claimCheckStreamMetadata.
        //
        // The public surface is a guest surface even for a signed-in visitor
        // — computed once and reused below (recalledMemoriesMetadata's own
        // call site) rather than calling treatAsGuest(req, user) twice.
        const isGuestTurn = treatAsGuest(req, user);
        let streamFailed = false;
        const claimCheckOnPart = claimCheckStreamMetadata({
          config: pipelineConfigFor(agent).claimCheck,
          user,
          isGuest: isGuestTurn,
          isLicensed: Boolean(checkLicense()["claim-check"]),
          // The PRE-inlining view of this turn's prompt (history + the new
          // message): result.originalMessages has already had every attached
          // document turned into a text part, which is the one thing the
          // fragment must suppress on.
          messages: [...result.previousMessages, ...(message ? [message] : [])],
          // This ctx is captured now, before the stream has run — but
          // `result.recall` keeps accumulating through it, so both of these
          // have to be read lazily, at `finish` time, same as
          // recalledMemoriesMetadata's own call below, not at construction
          // time when recall has not run yet.
          get recallHadItems() {
            return (result.recall?.list().length ?? 0) > 0;
          },
          // recalledMemoriesMetadata already owns the "may this viewer see
          // it" rule (guest + agent.memory_config.guests.showRecalled); ask
          // it rather than re-deriving that gate here, so the two can never
          // drift apart (see finish-metadata.ts's ClaimCheckTurnContext).
          get recalledMemories() {
            return recalledMemoriesMetadata({ recall: result.recall, agent, isGuest: isGuestTurn }).recalledMemories;
          },
        });

        const streamOptions: Parameters<typeof result.stream.pipeUIMessageStreamToResponse<ChatUIMessage>>[1] = {
          // The turn must still be saved when the viewer leaves mid-answer —
          // onFinish below is driven by the response writer, which a departed
          // client stalls forever. This drains a server-side tee instead, so
          // onFinish always runs with the complete answer. It replaces a
          // `result.stream.consumeStream()` call that claimed to do this and
          // could not: that drains a different tee branch (the raw
          // fullStream), one onFinish does not sit on. See
          // stream-persistence.ts.
          ...persistThroughDisconnect(),
          messageMetadata: ({ part }) => {
            // Accumulates on every part; returns the fragment only on
            // `finish`, and `{}` on everything else (including every part of
            // a turn whose agent has the check off).
            const claimCheck = claimCheckOnPart(part);
            // Per-step usage: the LAST step's inputTokens reflects the actual
            // prompt size of this turn (totalUsage sums every step's full
            // prompt, inflating multi-step turns ~stepCount×). Last write wins
            // because the SDK merges message-metadata chunks.
            if (part.type === "finish-step") {
              return {
                lastStepInputTokens: part.usage.inputTokens,
                lastStepOutputTokens: part.usage.outputTokens,
              };
            }
            if (part.type === "finish") {
              return {
                ...finishTurnMetadata({ totalUsage: part.totalUsage, startedAt: turnStartedAt, optimization: snapshotSafely(result.ledger, optimization.enabled) }),
                // The public surface is a guest surface even for a signed-in visitor:
                // the page renders in guest mode, so the data has to follow.
                ...recalledMemoriesMetadata({ recall: result.recall, agent, isGuest: isGuestTurn }),
                // The chat posts the check itself once the stream ends; this
                // only tells it that it may, and which sources to send.
                ...claimCheck,
              };
            }
            return undefined;
          },
          // The ChatUIMessage generic above is there to type-check the
          // messageMetadata return; the SDK reads only ids and roles off
          // originalMessages (to id the response message for persistence).
          // generate-stream hands back plain UIMessages, whose `metadata` is
          // `unknown` — wider than ChatMessageMetadata, not narrower — so
          // this assertion cannot hide a mistake in the metadata the callback
          // builds, which is the thing the generic is here to catch.
          originalMessages: result.originalMessages as ChatUIMessage[],
          sendReasoning: true,
          sendSources: true,
          onError: (error) => {
            streamFailed = true;
            console.error("[EXULU] chat response error.", error);
            if (headers.session) clearStreamActive(headers.session as string);
            void markSessionIdle(db, headers.session as string);
            let message: string;
            if (error == null) message = "unknown error";
            else if (typeof error === "string") message = error;
            else if (error instanceof Error) message = error.message;
            else message = JSON.stringify(error);
            return mapStreamErrorMessage(message);
          },
          generateMessageId: createIdGenerator({
            prefix: "msg_",
            size: 16,
          }),
          onFinish: async ({ messages, isContinuation, isAborted, responseMessage }) => {
            if (headers.session) clearStreamActive(headers.session as string);
            console.log(
              "[EXULU] onFinish",
              messages
                ?.map((msg) => msg.parts?.map((part) => (part.type === "text" ? part.text : null)))
                .join("\n"),
            );
            if (headers.session && user?.id) {
              await saveChat({
                session: headers.session as string,
                user: user.id,
                messages: messages,
                model: resolvedModelId,
              });
              // Only a turn that actually produced something counts as an
              // answer waiting to be read — a stream that died empty has its
              // shell dropped by saveChat, and must not light up the list.
              if (responseMessage?.parts?.length) {
                await markSessionAnswered(db, headers.session as string, responseMessage.parts.some(isPendingApprovalToolPart));
                // Sidekick sessions are not adoption of the platform's agents.
                if (adoptionSession && !isSidekickAgentId(agent.id)) {
                  void recordAdoptionDay(db, {
                    user, session: adoptionSession, agent: agent.id, guest: isGuestTurn,
                    failed: streamFailed || isAborted, request: message, answer: responseMessage,
                  });
                }
              } else {
                await markSessionIdle(db, headers.session as string);
              }
              clearSessionCurrentTask(headers.session as string).catch(() => { });
              // Routine-run sessions (spec §5.5): an answered approval card
              // resumes the paused run — CAS winner enqueues the continuation.
              // Messages are saved first so the continuation reload sees the
              // resolved approval. Never let this break the chat response.
              try {
                const resumed = await resumeRoutineRunIfWaiting(db, headers.session as string);
                if (resumed) {
                  console.log("[EXULU] resumed routine run for session " + headers.session);
                }
              } catch (resumeError) {
                console.error(
                  "[EXULU] failed to resume routine run for session " + headers.session,
                  resumeError,
                );
              }
            }
            // Usage tracking (memory usage spec §2.2): one row per recalled
            // memory per answer, guests included. Never affects the answer.
            if (agent.memory) {
              await recordMemoryUsage({
                db,
                recall: result.recall,
                contextId: agent.memory,
                agentId: agent.id,
                session: (headers.session as string | undefined) ?? null,
                messageId: responseMessage?.id ?? messages[messages.length - 1]?.id ?? randomUUID(),
                userId: user?.id ?? null,
              });
            }
            const metadata = messages[messages.length - 1]?.metadata as any;
            console.log("[EXULU] Finished streaming", metadata);
            console.log("[EXULU] Statistics", {
              label: agent.name,
              trigger: "agent",
            });
            if (statistics) {
              await Promise.all([
                updateStatistic({
                  name: "count",
                  label: statistics.label,
                  type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
                  trigger: statistics.trigger,
                  count: 1,
                  user: user?.id,
                  role: user?.role?.id,
                }),
                ...(metadata?.inputTokens
                  ? [
                    updateStatistic({
                      name: "inputTokens",
                      label: statistics.label,
                      type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
                      trigger: statistics.trigger,
                      count: metadata?.inputTokens,
                      user: user?.id,
                      role: user?.role?.id,
                    }),
                  ]
                  : []),
                ...(metadata?.outputTokens
                  ? [
                    updateStatistic({
                      name: "outputTokens",
                      label: statistics.label,
                      type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
                      trigger: statistics.trigger,
                      count: metadata?.outputTokens,
                    }),
                  ]
                  : []),
              ]);
            }
            // Savings ledger: one counter per measure that saved tokens this turn.
            // Next to the turn's other statistics; never affects the answer.
            if (result.ledger) {
              await recordLedgerStatistics({
                ledger: result.ledger,
                agentId: agent.id,
                trigger: statistics?.trigger ?? "agent",
                inputTokens: metadata?.inputTokens,
                modelId: resolvedModelId,
                cachedInputTokens: metadata?.cachedInputTokens,
                energyLicensed: sessionOptimizationLicensed(),
                user: user?.id,
                role: user?.role?.id,
                update: updateStatistic,
              });
            }
          },
        };
        if (reviews) {
          void pipeUIMessageStreamToResponse({
            response: res,
            stream: result.stream.toUIMessageStream<ChatUIMessage>(streamOptions).pipeThrough(reviews),
            consumeSseStream: streamOptions.consumeSseStream,
          });
        } else {
          result.stream.pipeUIMessageStreamToResponse<ChatUIMessage>(res, streamOptions);
        }

        return;
      } else {
        // Support custom instructions from the request body
        const customInstructions = req.body.customInstructions
          ? typeof req.body.customInstructions === "string"
            ? req.body.customInstructions
            : JSON.stringify(req.body.customInstructions)
          : "";

        const glossaryInstructions = withGlossary(
          customInstructions ? `${agent.instructions}\n\n${customInstructions}` : agent.instructions,
          agent.tools,
        );
        const baseInstructions = sidekickPrompt ? `${glossaryInstructions}\n\n${sidekickPrompt}` : glossaryInstructions;
        // The agent is told which structure its answer will be put into, so it
        // gathers and states what every field needs.
        const instructions = outputSchema
          ? `${baseInstructions}\n\n${outputSchemaInstructions(outputSchema)}`
          : baseInstructions;

        // A non-streamed run stores its turn too (the streaming branch does it
        // in onFinish): without this a caller that sends the session header
        // gets an answer and an empty session. Awaited before responding, so
        // a client that reads the session right after the call finds it.
        const storeSyncTurn = (answer: unknown) =>
          persistSyncTurn({
            session: headers.session,
            userId: user?.id,
            message: req.body.message,
            answer,
            model: resolvedModelId,
            save: saveChat,
            findMessageSession: async (messageId) =>
              (
                await db
                  .from("agent_messages")
                  .select(["session"])
                  .where({ message_id: messageId })
                  .first()
              )?.session,
          });

        let response: Awaited<ReturnType<typeof generateSync>>;
        try {
          response = await generateSync({
            contexts: contexts,
            agent: agent,
            user,
            req: req,
            instructions: instructions,
            session: headers.session as string,
            inputMessages: [req.body.message],
            currentTools: enabledTools,
            currentSkills: enabledSkills,
            allExuluTools: tools,
            languageModel: resolvedLanguageModel,
            exuluConfig: config,
            toolConfigs: agent.tools,
            contextWindow,
            disabledTools,
            sidekickContext,
            statistics: {
              label: agent.name,
              trigger: "agent",
            },
            onTokenUsage: async ({ inputTokens, outputTokens }) => {
            },
          });
        } catch (err) {
          console.error(
            "[EXULU] run request failed.",
            err instanceof Error ? err.message.slice(0, 500) : err,
          );
          const { status, body } = describeRequestError(err);
          res.status(status).send(body);
          return;
        }
        if (outputSchema) {
          try {
            const shaped = await respondWithOutputSchema({
              model: resolvedLanguageModel,
              system: baseInstructions,
              question: messageText(req.body.message),
              answer: typeof response === "string" ? response : JSON.stringify(response ?? ""),
              schema: outputSchema,
              // Same counters as the agent run itself; the run was already counted once.
              onUsage: async ({ inputTokens, outputTokens }) => {
                await Promise.all(
                  (
                    [
                      ["inputTokens", inputTokens],
                      ["outputTokens", outputTokens],
                    ] as const
                  )
                    .filter(([, count]) => count > 0)
                    .map(([name, count]) =>
                      updateStatistic({
                        name,
                        label: agent.name,
                        type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
                        trigger: "agent",
                        count,
                        user: user?.id,
                        role: user?.role?.id,
                      }),
                    ),
                );
              },
            });
            if (shaped.status === 200) await storeSyncTurn(shaped.body);
            res.status(shaped.status).json(shaped.body);
          } catch (err) {
            console.error(
              "[EXULU] output schema shaping failed.",
              err instanceof Error ? err.message.slice(0, 500) : err,
            );
            const { status, body } = describeRequestError(err);
            res.status(status).send(body);
          }
          return;
        }
        await storeSyncTurn(response);
        res.status(200).json(response);
        return;
      }
    });
  };

  // Compaction endpoint (spec §4) — sibling of the run route. Summarizes the
  // session's older history into a checkpoint message and returns it.
  const registerAgentCompactRoute = (slug: string) => {
    app.post(slug + "/:instance", async (req: Request, res: Response) => {
      const instance = req.params.instance;
      if (!instance) {
        res.status(400).json({ message: "Missing instance in request." });
        return;
      }
      const sessionID = (req.headers["session"] as string) || null;
      if (!sessionID) {
        res.status(400).json({ message: "Missing session header." });
        return;
      }
      const agent = await exuluApp.get().agent(instance);
      if (!agent) {
        res.status(404).json({ message: "Agent with id " + instance + " not found." });
        return;
      }
      const authenticationResult = await requestValidators.authenticate(req);
      if (!authenticationResult.user?.id) {
        res.status(authenticationResult.code || 401).json({ detail: `${authenticationResult.message}` });
        return;
      }
      const user = authenticationResult.user;
      // Same Sidekick rule as the run route (access and model).
      const sidekickGate = sidekickRunGate({
        agentId: agent.id,
        user,
        publicSurface: isPublicSurface(req),
        overrideModelId: req.headers["x-exulu-model-override"] as string | undefined,
        recommendedModel: isSidekickAgentId(agent.id)
          ? ((await resolveSidekickSettings(config)).recommendedModel ?? undefined)
          : undefined,
      });
      if (!sidekickGate.ok) {
        res.status(sidekickGate.status).json({ detail: sidekickGate.detail });
        return;
      }
      if (isExternalUser(user)) {
        if (externalRateLimitExceeded(String(user.id))) {
          res.status(429).json({ message: "Too many requests. Try again later." });
          return;
        }
      }
      const hasAccessToAgent = await checkRecordAccess(agent, "read", user);
      if (!hasAccessToAgent) {
        res.status(401).json({ message: "You don't have access to this agent." });
        return;
      }
      const { db } = await postgresClient();
      const sessionRow = await db.from("agent_sessions").where({ id: sessionID }).first();
      if (!sessionRow) {
        res.status(404).json({ message: "Session not found for session ID: " + sessionID });
        return;
      }
      const hasAccessToSession = await checkRecordAccess(sessionRow, "write", user);
      if (!hasAccessToSession) {
        res.status(401).json({ message: "You don't have access to this session." });
        return;
      }
      const sidekickSession = sidekickSessionGate({ agentId: agent.id, sessionAgentId: sessionRow.agent, hasSession: true });
      if (!sidekickSession.ok) {
        res.status(sidekickSession.status).json({ detail: sidekickSession.detail });
        return;
      }
      if (isStreamActive(sessionID)) {
        res.status(409).json({ message: "A response is still streaming for this session — try again when it finishes." });
        return;
      }
      const overrideModelId = req.headers["x-exulu-model-override"] as string | undefined;
      const modelId = sidekickGate.modelId ?? overrideModelId ?? agent.model;
      if (!modelId) {
        res.status(400).json({ message: `Agent ${agent.name} (${agent.id}) has no model configured.` });
        return;
      }
      let resolved: Awaited<ReturnType<typeof resolveModel>>;
      try {
        resolved = await resolveModel({ modelId, user, agent });
      } catch (err) {
        if (err instanceof ResolveModelError) {
          const status = err.code === "MODEL_FORBIDDEN" ? 403 : 400;
          res.status(status).json({ message: err.message, code: err.code });
          return;
        }
        throw err;
      }
      const contextWindow = await resolveContextWindow({
        modelId: resolved.model.id
      });
      const steer = typeof req.body?.steer === "string" ? req.body.steer : undefined;
      try {
        const result = await compactSession({
          sessionID,
          user,
          languageModel: resolved.languageModel,
          contextWindow,
          steer,
          modelId: resolved.model.id,
        });
        res.json(result);
      } catch (err) {
        if (err instanceof CompactionInsufficientError) {
          res.status(422).send(err.message);
          return;
        }
        console.error("[EXULU] compactSession failed.", err);
        res.status(500).json({ message: err instanceof Error ? err.message : "Compaction failed." });
      }
    });
  };

  // LiteLLM mode: a single handler at a fixed path. agent.slug is hydrated to
  // "/agents/litellm/run" in graphql/utilities/sanitize-and-hydrate-fields.ts
  // when isLiteLLMEnabled() is true, so the frontend constructs the same URL.
  if (isLiteLLMEnabled()) {
    registerAgentRunRoute("/agents/litellm/run");
  }

  if (isLiteLLMEnabled()) {
    registerAgentCompactRoute("/agents/litellm/compact");
  }

  // Follow-up message suggestions. Stateless: no session is loaded or written.
  // The frontend posts the last user+assistant exchange and gets back up to 3
  // short follow-up prompts the user might want to send next. Toggle lives on
  // the agent (`suggestions_enabled`) and is enforced client-side; this route
  // also rejects when the agent does not have it enabled.
  app.post("/agents/suggestions/:agentId", async (req: Request, res: Response) => {
    const agentId = req.params.agentId;
    if (!agentId) {
      res.status(400).json({ detail: "Missing agentId" });
      return;
    }

    const agent = await exuluApp.get().agent(agentId);
    if (!agent) {
      res.status(404).json({ detail: `Agent ${agentId} not found.` });
      return;
    }

    if (!agent.suggestions_enabled) {
      res.status(400).json({ detail: "Suggestions are not enabled for this agent." });
      return;
    }

    const authenticationResult = await requestValidators.authenticate(req);
    if (!authenticationResult.user?.id && agent.rights_mode !== "public") {
      res
        .status(authenticationResult.code || 500)
        .json({ detail: `${authenticationResult.message}` });
      return;
    }
    const user = authenticationResult.user;

    if (isExternalUser(user)) {
      if (externalRateLimitExceeded(String(user.id))) {
        res.status(429).json({ detail: "Too many requests. Try again later." });
        return;
      }
    }

    const scopeCheck = checkApiKeyScope(user, agentId);
    if (!scopeCheck.allowed) {
      res.status(scopeCheck.code).json({ detail: scopeCheck.reason });
      return;
    }

    const hasAccessToAgent = await checkRecordAccess(agent, "read", user);
    if (!hasAccessToAgent) {
      res.status(401).json({ detail: "You don't have access to this agent." });
      return;
    }

    const messages: UIMessage[] = Array.isArray(req.body.messages) ? req.body.messages : [];
    if (messages.length === 0) {
      res.status(400).json({ detail: "Missing messages in request body." });
      return;
    }

    if (!agent.model) {
      res.status(400).json({
        detail: `Agent ${agent.name} (${agent.id}) has no model configured.`,
      });
      return;
    }

    let resolved: Awaited<ReturnType<typeof resolveModel>>;
    try {
      resolved = await resolveModel({
        modelId: agent.model,
        user,
        agent: agent,
      });
    } catch (err) {
      if (err instanceof ResolveModelError) {
        const status = err.code === "MODEL_FORBIDDEN" ? 403 : 400;
        res.status(status).json({ detail: err.message, code: err.code });
        return;
      }
      throw err;
    }

    // The utility model, when the optimization sets one. A model that fails at call time falls
    // back to the agent's own model, so the route answers as it did before.
    const optimization = await resolveOptimizationForAgent(agent);
    let movedSuggestionCalls = 0;
    const { model: utilityCandidate, moved: suggestionsMoved } = await resolveUtilityModel({
      modelId: utilityModelId(optimization),
      fallback: resolved.languageModel,
      resolve: async (modelId) => {
        const utility = await resolveModel({ modelId, user, agent, rbacBypass: true });
        if (!utility.languageModel) throw new Error("the model has no language model");
        return utility.languageModel;
      },
    });
    const suggestionModel = suggestionsMoved
      ? withUtilityFallback({
        utility: utilityCandidate,
        fallback: resolved.languageModel,
        onMoved: () => {
          movedSuggestionCalls += 1;
        },
      })
      : resolved.languageModel;

    try {
      const { suggestions, usage } = await generateSuggestions({
        languageModel: suggestionModel,
        messages,
        agentInstructions: agent.instructions,
      });

      await Promise.all([
        updateStatistic({
          name: "count",
          label: agent.name,
          type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
          trigger: "agent",
          count: 1,
          user: user?.id,
          role: user?.role?.id,
        }),
        // Its own failure must not turn generated suggestions into a 500.
        ...(movedSuggestionCalls > 0
          ? [
            updateStatistic({
              name: UTILITY_CALLS_STATISTIC,
              label: agent.id,
              type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
              trigger: "agent",
              count: movedSuggestionCalls,
              user: user?.id,
              role: user?.role?.id,
            }).catch((err: unknown) => {
              console.error("[EXULU] could not record the utility calls of the follow-up suggestions", err);
            }),
          ]
          : []),
        ...(usage.inputTokens
          ? [
            updateStatistic({
              name: "inputTokens",
              label: agent.name,
              type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
              trigger: "agent",
              count: usage.inputTokens,
              user: user?.id,
              role: user?.role?.id,
            }),
          ]
          : []),
        ...(usage.outputTokens
          ? [
            updateStatistic({
              name: "outputTokens",
              label: agent.name,
              type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
              trigger: "agent",
              count: usage.outputTokens,
            }),
          ]
          : []),
      ]);

      res.status(200).json({ suggestions });
    } catch (err) {
      console.error("[EXULU] suggestions generation failed", err);
      res.status(500).json({
        detail: err instanceof Error ? err.message : "Failed to generate suggestions.",
      });
    }
  });

  // Speech-to-text transcription. Forwards a multipart audio upload to the
  // LiteLLM proxy's /v1/audio/transcriptions endpoint with the model name from
  // TRANSCRIPTION_MODEL. Gated on both EXULU_USE_LITELLM=true and
  // TRANSCRIPTION_MODEL being set; either missing → 503.
  //
  // Design doc: docs/superpowers/specs/2026-05-24-speech-to-text-transcription-design.md
  const MAX_TRANSCRIBE_BYTES = 25 * 1024 * 1024;
  const transcribeUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_TRANSCRIBE_BYTES },
  });

  // Shared by /transcribe and /transcription-jobs/:id/chunks: parses the
  // single "file" field and maps multer's size error to a 413.
  const transcribeUploadMiddleware = (req: Request, res: Response, next: NextFunction) => {
    transcribeUpload.single("file")(req, res, (err: unknown) => {
      if (!err) return next();
      const code = (err as { code?: string })?.code;
      if (code === "LIMIT_FILE_SIZE") {
        res.status(413).json({ detail: "Recording too large. Please record a shorter clip." });
        return;
      }
      res.status(400).json({ detail: err instanceof Error ? err.message : "Upload failed." });
    });
  };

  app.post(
    "/transcribe",
    transcribeUploadMiddleware,
    async (req: Request, res: Response) => {
      if (!isLiteLLMEnabled() || !process.env.TRANSCRIPTION_MODEL) {
        res.status(503).json({
          detail:
            "Speech-to-text is not enabled on this deployment. " +
            "Set EXULU_USE_LITELLM=true and TRANSCRIPTION_MODEL in the environment.",
        });
        return;
      }

      const authenticationResult = await requestValidators.authenticate(req);
      if (!authenticationResult.user?.id) {
        res
          .status(authenticationResult.code || 401)
          .json({ detail: authenticationResult.message });
        return;
      }

      const file = (req as Request & { file?: Express.Multer.File }).file;
      if (!file) {
        res.status(400).json({ detail: "No audio file provided in 'file' field." });
        return;
      }
      if (!file.mimetype.startsWith("audio/")) {
        res.status(400).json({
          detail: `Unsupported mimetype: ${file.mimetype}. Expected audio/*.`,
        });
        return;
      }

      try {
        await Promise.race([
          waitForLiteLLMReady(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("LiteLLM not ready")), 5_000),
          ),
        ]);
      } catch {
        res
          .status(503)
          .json({ detail: "Transcription service is not ready. Try again shortly." });
        return;
      }

      // Optional language hint (ISO-639-1, e.g. "de"). Without it Whisper
      // auto-detects, which sometimes flips short clips to English.
      const language =
        typeof req.body?.language === "string" && /^[a-z]{2}$/.test(req.body.language)
          ? req.body.language
          : undefined;

      try {
        const { text } = await transcribeAudio({ file, language });
        res.status(200).json({ text });
      } catch (err) {
        if (err instanceof TranscriptionError) {
          const code = err.upstreamStatus >= 500 ? 502 : err.upstreamStatus;
          res.status(code).json({ detail: err.message });
          return;
        }
        console.error("[EXULU] /transcribe failed", err);
        res.status(500).json({
          detail: err instanceof Error ? err.message : "Transcription failed.",
        });
      }
    },
  );

  // Live (browser microphone) recordings: one audio chunk per request,
  // appended to the job's raw_segments. Same gate/limits as /transcribe.
  // Design doc: docs/superpowers/specs/2026-09-23-live-recording-transcription-design.md §3.4
  registerLiveRecordingChunkRoute(app, {
    upload: transcribeUploadMiddleware,
    enabled: liveRecordingEnabled,
    authenticate: (req) => requestValidators.authenticate(req),
    getDb: async () => (await postgresClient()).db,
    assertOwns: assertOwnsTranscriptionJob,
    waitForLiteLLMReady,
    buildTags,
    transcribe: transcribeAudio,
    service: liveRecordingService,
  });

  // Reading view's Export menu: a saved transcript as markdown, docx, pdf,
  // csv or srt, built per request so the Include options can vary.
  // Design doc: docs/superpowers/specs/2026-09-29-transcripts-redesign-design.md §3.2
  registerTranscriptExportRoute(app, {
    authenticate: (req) => requestValidators.authenticate(req),
    getItem: async (itemId, user) => {
      const context = contexts?.find((c) => c.id === "transcriptions");
      if (!context) return undefined;
      const [item] = await context.getItems({
        filters: [{ id: { eq: itemId } }],
        fields: [
          "name",
          "recording_source",
          "recorded_at",
          "duration_seconds",
          "language",
          "speakers",
          "raw_segments",
          "corrected_segments",
          "post_processing",
        ],
        user: user as any,
        role: (user as any).role?.id,
      });
      return item as never;
    },
    // A job that has been reviewed but not published has no item to read
    // through getItems; the lookup applies the job's own ownership check
    // instead (transcriptionService.exportableJob). Pass the whole user,
    // not just its id — same as the GraphQL mutations do — so a
    // super_admin who reviewed someone else's transcript can also export it
    // (final fix wave, Finding 3).
    getJob: (jobId, user) => transcriptionService.exportableJob(jobId, user),
    convert: (markdown, format) => exportMarkdown(markdown, format),
  });

  // Sources section of the Transcripts settings page (spec §5): a per-source
  // reachability check behind the admin's "Test" button. Deliberately a
  // liveness probe, not a round trip through the model/bot itself — see
  // testSource's own doc comment. super_admin-gated like setTranscriptsSettings
  // (src/graphql/mutations/index.ts): the settings page is reachable from a
  // menu every user sees, so this server-side check is the real protection.
  const TRANSCRIPTION_SOURCES = ["upload", "meeting", "record"] as const;
  app.get("/transcription-sources/:source/test", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }
    if (!authResult.user.super_admin) {
      res.status(403).json({ detail: "Only a super admin can test a transcription source." });
      return;
    }
    const source = req.params.source ?? "";
    if (!(TRANSCRIPTION_SOURCES as readonly string[]).includes(source)) {
      res.status(400).json({ detail: `Unknown source "${source}".` });
      return;
    }
    try {
      const result = await testSource(source as TranscriptionSource, {
        whisperConfigured: () => transcriptionClient.isConfigured(),
        pingWhisper: async () => {
          await transcriptionClient.health();
        },
        recallConfigured: () => recallEnabled(),
        // A cheap authenticated GET (one bot, not a real listing) — enough to
        // prove the API key + region actually work, without pulling a page
        // of bots just to answer a liveness check.
        pingRecall: async () => {
          const url = `${recallApiBaseUrl()}/bot/?limit=1`;
          const response = await fetch(url, {
            headers: { Authorization: recallApiKey() as string, accept: "application/json" },
            signal: AbortSignal.timeout(10_000),
          }).catch((err) => {
            throw new Error(`Unable to reach the Recall API: ${(err as Error).message}`);
          });
          if (!response.ok) {
            const body = await response.text();
            throw new Error(`Recall API ${response.status}: ${body}`);
          }
        },
        recordModelConfigured: () => liveRecordingEnabled(),
        // Catalogue lookup, not a live transcription call: confirms
        // TRANSCRIPTION_MODEL is actually declared (and active) in the
        // deployed LiteLLM config, which is what "reachable" means for a
        // model this check must never spend tokens on.
        pingRecordModel: async () => {
          const modelName = process.env.TRANSCRIPTION_MODEL as string;
          const model = await findLiteLLMModel(modelName);
          if (!model) {
            throw new Error(`LiteLLM has no model named "${modelName}" (TRANSCRIPTION_MODEL).`);
          }
          if (model.active === false) {
            throw new Error(`Model "${modelName}" is configured but marked inactive in LiteLLM.`);
          }
        },
      });
      res.status(200).json(result);
    } catch (err) {
      res.status(400).json({ detail: (err as Error).message });
    }
  });

  // Text-to-speech. Forwards a JSON { text } payload to the LiteLLM proxy's
  // /v1/audio/speech endpoint with the model from TTS_MODEL and the optional
  // voice from TTS_VOICE, and streams the resulting MP3 bytes back as
  // audio/mpeg. Gated on both EXULU_USE_LITELLM=true and TTS_MODEL being set.
  //
  // Design doc: docs/superpowers/specs/2026-05-25-text-to-speech-design.md
  const MAX_TTS_INPUT_CHARS = 4000;

  app.post(
    "/speech",
    bodyParser.json({ limit: "64kb" }),
    async (req: Request, res: Response) => {
      if (!isLiteLLMEnabled() || !process.env.TTS_MODEL || !process.env.TTS_VOICE) {
        res.status(503).json({
          detail:
            "Text-to-speech is not enabled on this deployment. " +
            "Set EXULU_USE_LITELLM=true, TTS_MODEL, and TTS_VOICE in the environment.",
        });
        return;
      }

      const authenticationResult = await requestValidators.authenticate(req);
      if (!authenticationResult.user?.id) {
        res
          .status(authenticationResult.code || 401)
          .json({ detail: authenticationResult.message });
        return;
      }

      const text =
        typeof req.body?.text === "string" ? req.body.text.trim() : "";
      if (!text) {
        res.status(400).json({ detail: "Missing 'text' in request body." });
        return;
      }
      if (text.length > MAX_TTS_INPUT_CHARS) {
        res.status(400).json({
          detail: `Text too long (${text.length} chars). Max ${MAX_TTS_INPUT_CHARS}.`,
        });
        return;
      }

      try {
        await Promise.race([
          waitForLiteLLMReady(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("LiteLLM not ready")), 5_000),
          ),
        ]);
      } catch {
        res
          .status(503)
          .json({ detail: "Speech service is not ready. Try again shortly." });
        return;
      }

      try {
        const audio = await synthesizeSpeech({ text });
        res.status(200);
        res.setHeader("Content-Type", "audio/mpeg");
        res.setHeader("Content-Length", String(audio.length));
        res.setHeader("Cache-Control", "no-store");
        res.send(audio);
      } catch (err) {
        if (err instanceof SpeechError) {
          const code = err.upstreamStatus >= 500 ? 502 : err.upstreamStatus;
          res.status(code).json({ detail: err.message });
          return;
        }
        console.error("[EXULU] /speech failed", err);
        res.status(500).json({
          detail: err instanceof Error ? err.message : "Speech generation failed.",
        });
      }
    },
  );

  // Image generation routes — back the in-chat ImageGenerationWidget.
  //
  // Design doc: docs/superpowers/specs/2026-05-31-in-chat-image-generation-design.md
  //
  // All four routes share the same preconditions (LiteLLM + S3 + session
  // RBAC) so the boilerplate is collected into helpers below. parseImage
  // GenerationModels is called once and cached for the lifetime of the
  // route registration — LiteLLM never reloads model_list without a
  // restart, and the parser is the boot-time fail-fast gate already.
  const imageModelsByName: Map<string, ImageGenerationModel> = (() => {
    if (!isLiteLLMEnabled() || !config?.fileUploads) return new Map();
    try {
      const configPath =
        process.env.LITELLM_CONFIG_PATH ??
        resolvePath(process.cwd(), "./config.litellm.yaml");
      const models = parseImageGenerationModels(configPath);
      return new Map(models.map((m) => [m.model_name, m]));
    } catch (err) {
      // The parser threw on misconfiguration. Boot already failed via
      // ExuluApp.create(); if we somehow got here, refuse to register
      // image routes rather than crash the server.
      console.error(
        "[EXULU] Skipping /images/* routes due to config.litellm.yaml error:",
        (err as Error).message,
      );
      return new Map();
    }
  })();

  const imageRoutesEnabled =
    isLiteLLMEnabled() &&
    !!config?.fileUploads?.s3region &&
    !!config?.fileUploads?.s3key &&
    !!config?.fileUploads?.s3secret &&
    !!config?.fileUploads?.s3Bucket &&
    imageModelsByName.size > 0;

  const respond503ImagesNotEnabled = (res: Response) => {
    res.status(503).json({
      detail:
        "Image generation is not enabled on this deployment. Requires " +
        "EXULU_USE_LITELLM=true, S3 fileUploads configuration, and at least " +
        "one model in config.litellm.yaml with model_info.type=image_generation.",
    });
  };

  const loadAuthedSession = async (
    req: Request,
    res: Response,
    sessionId: string,
    rights: "read" | "write",
  ) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res
        .status(authResult.code || 401)
        .json({ detail: authResult.message });
      return null;
    }
    const { db } = await postgresClient();
    const session = await db
      .from("agent_sessions")
      .where({ id: sessionId })
      .first();
    if (!session) {
      res.status(404).json({ detail: `Session ${sessionId} not found.` });
      return null;
    }
    const allowed = await hasSessionAccess(db, session, rights, authResult.user);
    if (!allowed) {
      res
        .status(403)
        .json({ detail: `You don't have ${rights} access to this session.` });
      return null;
    }
    return { user: authResult.user, session, db } as const;
  };

  const projectRbac = async (project: any) => {
    const { db } = await postgresClient();
    // The rbac table stores the SINGULAR entity name for projects ("project"); the
    // plural loadAuthedSession passes for sessions would match nothing here.
    return RBACResolver(db, "project", project.id, project.rights_mode || "private");
  };

  const loadAuthedProject = makeLoadAuthedProject({
    authenticate: (req) => requestValidators.authenticate(req),
    getProject: async (id) => {
      const { db } = await postgresClient();
      return db.from("projects").where({ id }).first();
    },
    getRbac: projectRbac,
  });

  /**
   * Resolve a saved style by id and verify the calling user has read access
   * to it. Returns the parsed style content (or null if no styleId given).
   * Throws via res.json on missing/forbidden so callers can early-return.
   */
  const loadStyle = async (
    db: Knex,
    styleId: string | undefined,
    user: any,
    res: Response,
  ): Promise<{ markdown: string | null; id: string | null } | "error"> => {
    if (!styleId) return { markdown: null, id: null };
    const row = await db
      .from("platform_configurations")
      .where({ id: styleId })
      .first();
    if (!row) {
      res.status(404).json({ detail: `Style ${styleId} not found.` });
      return "error";
    }
    const rbac = await RBACResolver(
      db,
      "platform_configuration",
      row.id,
      row.rights_mode || "private",
    );
    const allowed = await checkRecordAccess(
      { ...row, RBAC: rbac },
      "read",
      user,
    );
    if (!allowed) {
      res.status(403).json({ detail: "You don't have access to that style." });
      return "error";
    }
    const value =
      typeof row.config_value === "string"
        ? (() => { try { return JSON.parse(row.config_value); } catch { return null; } })()
        : row.config_value;
    return { markdown: value?.markdown ?? null, id: row.id };
  };

  const validateGenerationParams = (
    body: any,
    res: Response,
  ): null | {
    model: ImageGenerationModel;
    prompt: string;
    n: number;
    size?: string;
    quality?: string;
  } => {
    const { model: modelName, prompt, n, size, quality } = body || {};
    const model = typeof modelName === "string" ? imageModelsByName.get(modelName) : undefined;
    if (!model) {
      res.status(400).json({
        detail: `Unknown image-generation model "${modelName}". ` +
          `Available: ${[...imageModelsByName.keys()].join(", ")}.`,
      });
      return null;
    }
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      res.status(400).json({ detail: "prompt must be a non-empty string." });
      return null;
    }
    const requestedN = typeof n === "number" ? n : 1;
    if (!Number.isInteger(requestedN) || requestedN < 1 || requestedN > model.max_n) {
      res.status(400).json({
        detail: `n must be an integer between 1 and ${model.max_n} for model ${model.model_name}.`,
      });
      return null;
    }
    if (size && !model.sizes.includes(size)) {
      res.status(400).json({
        detail: `size "${size}" is not supported by ${model.model_name}. ` +
          `Allowed: ${model.sizes.join(", ")}.`,
      });
      return null;
    }
    if (quality && !model.qualities.includes(quality)) {
      res.status(400).json({
        detail: `quality "${quality}" is not supported by ${model.model_name}. ` +
          `Allowed: ${model.qualities.join(", ")}.`,
      });
      return null;
    }
    return { model, prompt, n: requestedN, size, quality };
  };

  const uploadGeneratedImages = async (
    images: { buffer: Buffer; contentType: string; extension: string; revisedPrompt?: string }[],
    sessionId: string,
    toolCallId: string,
    userId: number,
  ): Promise<{ keys: string[]; revisedPrompts: (string | null)[]; presignedUrls: string[] }> => {
    if (!config?.fileUploads) {
      throw new Error("File uploads not configured.");
    }
    const keys: string[] = [];
    const revisedPrompts: (string | null)[] = [];
    for (const img of images) {
      const filename = `${randomUUID()}.${img.extension}`;
      const key = `sessions/${sessionId}/images/${toolCallId}/${filename}`;
      const fullKey = await uploadFile(
        img.buffer,
        key,
        config,
        { contentType: img.contentType },
        userId,
      );
      keys.push(fullKey);
      revisedPrompts.push(img.revisedPrompt ?? null);
    }
    const presignedUrls = await Promise.all(
      keys.map((fullKey) => {
        const slash = fullKey.indexOf("/");
        const bucket = slash > 0 ? fullKey.slice(0, slash) : config!.fileUploads!.s3Bucket;
        const objectKey = slash > 0 ? fullKey.slice(slash + 1) : fullKey;
        return getPresignedUrl(bucket, objectKey, config!);
      }),
    );
    return { keys, revisedPrompts, presignedUrls };
  };

  app.post("/images/generate", async (req: Request, res: Response) => {
    if (!imageRoutesEnabled) return respond503ImagesNotEnabled(res);
    const { sessionId, toolCallId, styleId } = req.body || {};
    if (typeof sessionId !== "string" || typeof toolCallId !== "string") {
      res.status(400).json({ detail: "sessionId and toolCallId are required." });
      return;
    }
    const authed = await loadAuthedSession(req, res, sessionId, "write");
    if (!authed) return;

    const params = validateGenerationParams(req.body, res);
    if (!params) return;

    const style = await loadStyle(authed.db, styleId, authed.user, res);
    if (style === "error") return;

    const finalPrompt = style.markdown
      ? `${params.prompt}\n\n${style.markdown}`
      : params.prompt;

    try {
      await Promise.race([
        waitForLiteLLMReady(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("LiteLLM not ready")), 5_000),
        ),
      ]);
    } catch {
      res.status(503).json({ detail: "Image service is not ready. Try again shortly." });
      return;
    }

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    try {
      const images = await generateImage({
        model: params.model.model_name,
        prompt: finalPrompt,
        n: params.n,
        size: params.size,
        quality: params.quality,
        signal: abortController.signal,
      });

      const { keys, revisedPrompts, presignedUrls } = await uploadGeneratedImages(
        images, sessionId, toolCallId, authed.user.id,
      );

      const [row] = await authed.db("image_generations")
        .insert({
          session_id: sessionId,
          tool_call_id: toolCallId,
          user_id: authed.user.id,
          operation: "generate",
          model: params.model.model_name,
          prompt: params.prompt,
          applied_style_id: style.id,
          applied_style_markdown: style.markdown,
          size: params.size,
          quality: params.quality,
          n: params.n,
          image_keys: JSON.stringify(keys),
          revised_prompts: JSON.stringify(revisedPrompts),
          selected: false,
        })
        .returning("*");

      res.status(200).json({
        generationId: row.id,
        images: keys.map((key, i) => ({
          key,
          presignedUrl: presignedUrls[i],
          revisedPrompt: revisedPrompts[i],
        })),
      });
    } catch (err) {
      if (abortController.signal.aborted) return;
      if (err instanceof ImageGenerationError) {
        const code = err.upstreamStatus >= 500 ? 502 : err.upstreamStatus;
        res.status(code).json({ detail: err.message });
        return;
      }
      console.error("[EXULU] /images/generate failed", err);
      res.status(500).json({
        detail: err instanceof Error ? err.message : "Image generation failed.",
      });
    }
  });

  app.post("/images/edit", async (req: Request, res: Response) => {
    if (!imageRoutesEnabled) return respond503ImagesNotEnabled(res);
    const { sessionId, toolCallId, styleId, referenceImageKeys, maskKey } = req.body || {};
    if (typeof sessionId !== "string" || typeof toolCallId !== "string") {
      res.status(400).json({ detail: "sessionId and toolCallId are required." });
      return;
    }
    if (!Array.isArray(referenceImageKeys) || referenceImageKeys.length === 0) {
      res.status(400).json({ detail: "referenceImageKeys must be a non-empty array." });
      return;
    }
    const authed = await loadAuthedSession(req, res, sessionId, "write");
    if (!authed) return;

    const params = validateGenerationParams(req.body, res);
    if (!params) return;
    if (!params.model.supports_edit) {
      res.status(400).json({
        detail: `Model ${params.model.model_name} does not support image editing.`,
      });
      return;
    }

    // Reference keys must either live in this user's S3 folder (uploaded
    // via Uppy) or under the session's images dir. This stops a caller
    // from "editing" another user's images by guessing their S3 keys.
    const userPrefix = `user_${authed.user.id}/`;
    const sessionPrefix = `sessions/${sessionId}/`;
    const ownsKey = (k: string) => k.includes(userPrefix) || k.includes(sessionPrefix);
    if (!referenceImageKeys.every((k: any) => typeof k === "string" && ownsKey(k))) {
      res.status(403).json({ detail: "One or more reference image keys are not accessible." });
      return;
    }
    if (maskKey && (typeof maskKey !== "string" || !ownsKey(maskKey))) {
      res.status(403).json({ detail: "Mask image is not accessible." });
      return;
    }

    const style = await loadStyle(authed.db, styleId, authed.user, res);
    if (style === "error") return;
    const finalPrompt = style.markdown
      ? `${params.prompt}\n\n${style.markdown}`
      : params.prompt;

    try {
      await Promise.race([
        waitForLiteLLMReady(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("LiteLLM not ready")), 5_000),
        ),
      ]);
    } catch {
      res.status(503).json({ detail: "Image service is not ready. Try again shortly." });
      return;
    }

    const fetchRef = async (fullKey: string) => {
      const slash = fullKey.indexOf("/");
      const objectKey = slash > 0 ? fullKey.slice(slash + 1) : fullKey;
      const buf = await getS3ObjectBytes(objectKey, config!);
      const filename = fullKey.split("/").pop() ?? "image.png";
      const ext = filename.split(".").pop()?.toLowerCase() ?? "png";
      const mimetype = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`;
      return { buffer: buf, filename, mimetype };
    };

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    try {
      const references = await Promise.all(referenceImageKeys.map(fetchRef));
      const mask = maskKey ? await fetchRef(maskKey) : undefined;

      const images = await editImage({
        model: params.model.model_name,
        prompt: finalPrompt,
        references,
        mask,
        n: params.n,
        size: params.size,
        quality: params.quality,
        signal: abortController.signal,
      });

      const { keys, revisedPrompts, presignedUrls } = await uploadGeneratedImages(
        images, sessionId, toolCallId, authed.user.id,
      );

      const [row] = await authed.db("image_generations")
        .insert({
          session_id: sessionId,
          tool_call_id: toolCallId,
          user_id: authed.user.id,
          operation: "edit",
          model: params.model.model_name,
          prompt: params.prompt,
          applied_style_id: style.id,
          applied_style_markdown: style.markdown,
          size: params.size,
          quality: params.quality,
          n: params.n,
          reference_image_keys: JSON.stringify(referenceImageKeys),
          mask_image_key: maskKey,
          image_keys: JSON.stringify(keys),
          revised_prompts: JSON.stringify(revisedPrompts),
          selected: false,
        })
        .returning("*");

      res.status(200).json({
        generationId: row.id,
        images: keys.map((key, i) => ({
          key,
          presignedUrl: presignedUrls[i],
          revisedPrompt: revisedPrompts[i],
        })),
      });
    } catch (err) {
      if (abortController.signal.aborted) return;
      if (err instanceof ImageGenerationError) {
        const code = err.upstreamStatus >= 500 ? 502 : err.upstreamStatus;
        res.status(code).json({ detail: err.message });
        return;
      }
      console.error("[EXULU] /images/edit failed", err);
      res.status(500).json({
        detail: err instanceof Error ? err.message : "Image edit failed.",
      });
    }
  });

  app.post("/images/select", async (req: Request, res: Response) => {
    if (!imageRoutesEnabled) return respond503ImagesNotEnabled(res);
    const { sessionId, toolCallId, selections } = req.body || {};
    if (typeof sessionId !== "string" || typeof toolCallId !== "string") {
      res.status(400).json({ detail: "sessionId and toolCallId are required." });
      return;
    }
    if (!Array.isArray(selections) || selections.length === 0) {
      res.status(400).json({ detail: "selections must be a non-empty array." });
      return;
    }
    const authed = await loadAuthedSession(req, res, sessionId, "write");
    if (!authed) return;

    const rows: any[] = await authed.db("image_generations")
      .where({ session_id: sessionId, tool_call_id: toolCallId })
      .select("*");
    const rowsById = new Map(rows.map((r) => [r.id, r]));

    const selectedDetails: {
      key: string;
      presignedUrl: string;
      prompt: string;
      model: string;
      styleName: string | null;
    }[] = [];
    const rowsToMarkSelected = new Set<string>();

    for (const sel of selections) {
      if (typeof sel?.generationId !== "string" || typeof sel?.imageKey !== "string") {
        res.status(400).json({ detail: "Each selection needs generationId + imageKey." });
        return;
      }
      const row = rowsById.get(sel.generationId);
      if (!row) {
        res.status(404).json({ detail: `Generation ${sel.generationId} not found in this tool call.` });
        return;
      }
      const keys = Array.isArray(row.image_keys)
        ? row.image_keys
        : (() => { try { return JSON.parse(row.image_keys); } catch { return []; } })();
      if (!keys.includes(sel.imageKey)) {
        res.status(400).json({ detail: `imageKey not part of generation ${sel.generationId}.` });
        return;
      }
      const slash = sel.imageKey.indexOf("/");
      const bucket = slash > 0 ? sel.imageKey.slice(0, slash) : config!.fileUploads!.s3Bucket;
      const objectKey = slash > 0 ? sel.imageKey.slice(slash + 1) : sel.imageKey;
      const presignedUrl = await getPresignedUrl(bucket, objectKey, config!);

      let styleName: string | null = null;
      if (row.applied_style_id) {
        const styleRow = await authed.db("platform_configurations")
          .where({ id: row.applied_style_id })
          .first();
        const parsed = styleRow?.config_value && typeof styleRow.config_value === "string"
          ? (() => { try { return JSON.parse(styleRow.config_value); } catch { return null; } })()
          : styleRow?.config_value;
        styleName = parsed?.name ?? null;
      }

      selectedDetails.push({
        key: sel.imageKey,
        presignedUrl,
        prompt: row.prompt,
        model: row.model,
        styleName,
      });
      rowsToMarkSelected.add(row.id);
    }

    await authed.db("image_generations")
      .whereIn("id", [...rowsToMarkSelected])
      .update({ selected: true });

    // Append a system message so the assistant sees the selection on its
    // next turn (no mutation of historical assistant messages).
    const lines = selectedDetails.map((d) =>
      `- ${d.presignedUrl} (prompt: "${d.prompt}", model: ${d.model}${d.styleName ? `, style: ${d.styleName}` : ""})`,
    );
    const messageText =
      "The user generated and selected the following image(s) in this chat:\n" +
      lines.join("\n");

    const messageId = randomUUID();
    const uiMessage = {
      id: messageId,
      role: "system",
      parts: [{ type: "text", text: messageText }],
    };
    await authed.db("agent_messages").insert({
      content: JSON.stringify(uiMessage),
      message_id: messageId,
      session: sessionId,
      user: authed.user.id,
    });

    res.status(200).json({ ok: true, systemMessage: uiMessage, selectedImages: selectedDetails });
  });

  app.get("/images/history", async (req: Request, res: Response) => {
    if (!imageRoutesEnabled) return respond503ImagesNotEnabled(res);
    const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
    const toolCallId = typeof req.query.toolCallId === "string" ? req.query.toolCallId : "";
    if (!sessionId || !toolCallId) {
      res.status(400).json({ detail: "sessionId and toolCallId query params are required." });
      return;
    }
    const authed = await loadAuthedSession(req, res, sessionId, "read");
    if (!authed) return;

    const rows: any[] = await authed.db("image_generations")
      .where({ session_id: sessionId, tool_call_id: toolCallId })
      .orderBy("createdAt", "asc")
      .select("*");

    const parseList = (v: any): string[] => {
      if (!v) return [];
      if (Array.isArray(v)) return v;
      try { return JSON.parse(v); } catch { return []; }
    };
    const sign = async (fullKey: string) => {
      const slash = fullKey.indexOf("/");
      const bucket = slash > 0 ? fullKey.slice(0, slash) : config!.fileUploads!.s3Bucket;
      const objectKey = slash > 0 ? fullKey.slice(slash + 1) : fullKey;
      return getPresignedUrl(bucket, objectKey, config!);
    };

    const history = await Promise.all(rows.map(async (r) => {
      const keys = parseList(r.image_keys);
      const refs = parseList(r.reference_image_keys);
      const revisedPrompts = parseList(r.revised_prompts);
      const [imageUrls, referenceUrls] = await Promise.all([
        Promise.all(keys.map(sign)),
        Promise.all(refs.map(sign)),
      ]);
      return {
        generationId: r.id,
        createdAt: r.createdAt,
        operation: r.operation,
        model: r.model,
        prompt: r.prompt,
        appliedStyleId: r.applied_style_id ?? null,
        appliedStyleMarkdown: r.applied_style_markdown ?? null,
        size: r.size ?? null,
        quality: r.quality ?? null,
        n: r.n ?? 1,
        selected: !!r.selected,
        error: r.error ?? null,
        maskImageKey: r.mask_image_key ?? null,
        images: keys.map((key, i) => ({
          key,
          presignedUrl: imageUrls[i],
          revisedPrompt: revisedPrompts[i] ?? null,
        })),
        references: refs.map((key, i) => ({ key, presignedUrl: referenceUrls[i] })),
      };
    }));

    res.status(200).json({ history });
  });

  // LiteLLM admin UI pass-through. The mount path is taken from
  // config.litellm.uiPath (default "/litellm-admin"); set to an empty string
  // in ExuluConfig to disable. ExuluApp.create() mirrors the same value
  // into process.env.LITELLM_UI_PATH so the supervisor passes a matching
  // SERVER_ROOT_PATH to LiteLLM — without that, the UI's internal asset
  // URLs and redirects 404 because they wouldn't include the prefix.
  //
  // Auth model: the LiteLLM UI authenticates the operator with
  // LITELLM_MASTER_KEY via its own login form. We do NOT gate this proxy
  // behind Exulu auth, because once SSO/cookies are involved the UI's own
  // login flow stops working. As long as the master key is a strong secret,
  // public exposure of this path is acceptable. If stronger isolation is
  // needed, run LiteLLM as its own service behind IAP instead.
  //
  // Registered BEFORE /litellm/:project so the mount path can collide with
  // a project-shaped URL without being swallowed by the API handler.

  if (isLiteLLMEnabled() && LITELLM_UI_PATH) {
    console.log("[EXULU] Registering LiteLLM UI at", LITELLM_UI_PATH);
    app.use(LITELLM_UI_PATH, async (req: Request, res: Response) => {
      const host = process.env.LITELLM_HOST ?? "127.0.0.1";
      const port = process.env.LITELLM_PORT ?? "4000";

      // LiteLLM does NOT follow FastAPI root_path semantics for SERVER_ROOT_PATH:
      // it mounts its routes at the literal prefixed paths inside the app
      // (e.g. /litellm-admin/ui/, /litellm-admin/swagger/...). Hitting the
      // upstream without the prefix returns 404. Express's app.use strips
      // the mount path from req.url, so we re-prepend litellmUiPath when
      // forwarding upstream. (Verified: curl /ui/ → 404, curl /litellm-admin/ui/ → 200.)
      const upstreamUrl = `http://${host}:${port}${LITELLM_UI_PATH}${req.url}`;

      const upstreamHeaders: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const lower = name.toLowerCase();
        if (
          lower === "host" ||
          lower === "content-length" ||
          lower === "connection" ||
          lower === "transfer-encoding" ||
          lower === "accept-encoding"
        )
          continue;
        upstreamHeaders[name] = Array.isArray(value) ? value.join(", ") : value;
      }

      // Body handling: express.json() has already consumed JSON bodies into
      // req.body by the time we get here. Re-serialize JSON, otherwise send
      // no body. Multipart uploads are not supported through this proxy —
      // the LiteLLM admin UI doesn't currently require them.
      const methodHasBody = !["GET", "HEAD"].includes(req.method);
      let body: string | undefined;
      if (
        methodHasBody &&
        req.body &&
        typeof req.body === "object" &&
        Object.keys(req.body).length > 0
      ) {
        body = JSON.stringify(req.body);
        upstreamHeaders["content-type"] = "application/json";
      }

      try {
        const upstream = await fetch(upstreamUrl, {
          method: req.method,
          headers: upstreamHeaders,
          body,
          // Pass redirects through to the browser so LiteLLM's post-login
          // redirect lands the user on the right URL (the Location already
          // includes SERVER_ROOT_PATH).
          redirect: "manual",
        });

        res.status(upstream.status);
        upstream.headers.forEach((value, name) => {
          const lower = name.toLowerCase();
          if (
            lower === "content-encoding" ||
            lower === "content-length" ||
            lower === "transfer-encoding" ||
            lower === "connection"
          )
            return;
          if (lower === "location") {
            // Rewrite the Location header so the browser stays on the proxy.
            // Starlette's StaticFiles emits absolute URLs with LiteLLM's bind
            // address for its trailing-slash redirect (and FastAPI's auth
            // flows do similar things). Strip any absolute scheme://host[:port]
            // prefix and keep only the path — we deliberately do NOT compare
            // against LITELLM_HOST/LITELLM_PORT, because Starlette can render
            // the netloc as `127.0.0.1`, `localhost`, or the container's
            // hostname depending on what reaches it as the Host header, and
            // any mismatch with the env-derived origin would silently leak
            // the upstream URL to the browser. After stripping, force the
            // path under our mount so the next hop comes back through Exulu.
            const absolute = value.match(/^https?:\/\/[^/]+(\/.*)?$/);
            let loc = absolute ? absolute[1] ?? "/" : value;
            if (
              loc.startsWith("/") &&
              loc !== LITELLM_UI_PATH &&
              !loc.startsWith(`${LITELLM_UI_PATH}/`)
            ) {
              loc = `${LITELLM_UI_PATH}${loc}`;
            }
            res.setHeader(name, loc);
            return;
          }
          res.setHeader(name, value);
        });

        if (!upstream.body) {
          res.end();
          return;
        }

        const reader = upstream.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) res.write(value);
          }
        } finally {
          reader.releaseLock();
        }
        res.end();
      } catch (err) {
        console.error("[EXULU] LiteLLM UI proxy failed", err);
        if (!res.headersSent) {
          res.status(502).json({
            detail: err instanceof Error ? err.message : "LiteLLM UI proxy failed.",
          });
        } else {
          res.end();
        }
      }
    });
  }

  // Generic LiteLLM pass-through. Anything under /litellm/:project/v1/* is
  // forwarded to the local LiteLLM server with the master key injected as the
  // Authorization header, so callers never see it. Exulu authentication gates
  // access and the identity needs the role right Inference (super-admin people
  // always pass, Agents-scoped API keys are always refused), and the request is tagged with the user+role+project for
  // cost attribution (same scheme as resolve-model.ts). Restricted to the /v1
  // OpenAI-compatible surface — LiteLLM admin paths (/model/new,
  // /key/generate, /user/*, etc.) are not reachable.
  //
  // The :project param is mandatory and mirrors /gateway/anthropic: pass
  // "DEFAULT" for no project association, otherwise the caller must have
  // access to the referenced project id.
  //
  // The upstream response is streamed back as-is, which lets SSE endpoints
  // (e.g. /v1/chat/completions with stream=true) work transparently.
  app.use("/litellm/:project", async (req: Request, res: Response) => {
    if (!isLiteLLMEnabled()) {
      res.status(503).json({
        detail:
          "LiteLLM is not enabled on this deployment. Set EXULU_USE_LITELLM=true.",
      });
      return;
    }
    const masterKey = process.env.LITELLM_MASTER_KEY;
    if (!masterKey) {
      res.status(503).json({ detail: "LITELLM_MASTER_KEY is not configured." });
      return;
    }

    const authenticationResult = await requestValidators.authenticate(req);
    if (!authenticationResult.user?.id) {
      console.log("[EXULU] /litellm failed authentication", authenticationResult);
      res
        .status(authenticationResult.code || 401)
        .json({ detail: authenticationResult.message });
      return;
    }
    const user = authenticationResult.user;

    const gatewayAccess = checkGatewayAccess(user);
    if (!gatewayAccess.allowed) {
      res.status(gatewayAccess.code).json({ detail: gatewayAccess.reason });
      return;
    }

    // Allowlist the OpenAI-compatible surface. Admin paths fail closed so
    // future LiteLLM admin endpoints don't accidentally become reachable.
    if (!isLiteLLMPassthroughPathAllowed(req.path)) {
      res.status(403).json({
        detail: `Path ${req.path} is not exposed through the Exulu LiteLLM proxy.`,
      });
      return;
    }

    let project: Project | null = null;
    if (req.params.project && req.params.project !== "DEFAULT") {
      const { db } = await postgresClient();
      let projectQuery = db("projects");
      projectQuery.select("*");
      projectQuery = applyAccessControl(
        projectsSchema(),
        projectQuery,
        authenticationResult.user,
      );
      projectQuery.where({ id: req.params.project });
      project = await projectQuery.first();

      if (!project) {
        res.status(404).json({
          detail: "Project not found or you do not have access to it.",
        });
        return;
      }
    }

    const host = process.env.LITELLM_HOST ?? "127.0.0.1";
    const port = process.env.LITELLM_PORT ?? "4000";

    // app.use strips the mount path, so req.url here is the suffix including
    // any query string (e.g. "/v1/chat/completions?stream=true").
    const upstreamUrl = `http://${host}:${port}${req.url}`;

    const upstreamHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = name.toLowerCase();
      if (
        lower === "authorization" ||
        lower === "host" ||
        lower === "content-length" ||
        lower === "connection" ||
        lower === "transfer-encoding" ||
        lower === "accept-encoding"
      )
        continue;
      upstreamHeaders[name] = Array.isArray(value) ? value.join(", ") : value;
    }
    upstreamHeaders["authorization"] = `Bearer ${masterKey}`;

    // Re-serialize the JSON body that the global express.json() middleware
    // already parsed. Non-JSON request bodies (e.g. multipart uploads) are
    // not supported here — those have dedicated routes like /transcribe.
    const methodHasBody = !["GET", "HEAD"].includes(req.method);
    let body: string | undefined;
    if (
      methodHasBody &&
      req.body &&
      typeof req.body === "object" &&
      Object.keys(req.body).length > 0
    ) {
      body = JSON.stringify(req.body);
      upstreamHeaders["content-type"] = "application/json";
    }

    // Inject Exulu identity into the LiteLLM request body as metadata.tags
    // for cost attribution. createTaggedFetch is a no-op for GETs and for
    // bodies it can't parse as JSON, so it's safe to wrap unconditionally.
    // Fall back to the caller's own project (set on API keys) when no explicit
    // request project is supplied, so API-triggered requests are attributed to
    // the key's project. `user.team` / `user.project` are hydrated at auth time.
    const attributedProject = project ?? user.project;
    const tags = buildTags({
      user_id: user.id,
      role_id: user.role?.id,
      project_id: attributedProject?.id,
      user_name: user.email,
      role_name: user.role?.name,
      project_name: attributedProject?.name,
      team_id: user.team?.id,
      team_name: user.team?.name,
    });

    if (tags?.length) {
      upstreamHeaders["x-litellm-tags"] = tags.join(",");
      upstreamHeaders["x-litellm-spend-logs-metadata"] = JSON.stringify({
        user_id: user.id,
        user_name: user.email,
        role_id: user.role?.id,
        role_name: user.role?.name,
        team_id: user.team?.id,
        team_name: user.team?.name,
        project_id: attributedProject?.id || "DEFAULT",
        project_name: attributedProject?.name,
      });
    }
    console.log("[EXULU] Built tags", tags);

    // Lazily provision the global per-user budget tag if a default is configured.
    // Safe to await — the service swallows its own errors and never throws.
    await provisionDefaultUserBudget(user.id);

    const taggedFetch = createTaggedFetch(tags) as unknown as typeof globalThis.fetch;

    try {
      const upstream = await taggedFetch(upstreamUrl, {
        method: req.method,
        headers: upstreamHeaders,
        body,
      });

      res.status(upstream.status);
      upstream.headers.forEach((value, name) => {
        const lower = name.toLowerCase();
        // Node fetch transparently decompresses, so the original
        // content-encoding/length no longer describe the bytes we forward.
        if (
          lower === "content-encoding" ||
          lower === "content-length" ||
          lower === "transfer-encoding" ||
          lower === "connection"
        )
          return;
        res.setHeader(name, value);
      });

      if (!upstream.body) {
        res.end();
        return;
      }

      const reader = upstream.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) res.write(value);
        }
      } finally {
        reader.releaseLock();
      }
      res.end();
    } catch (err) {
      console.error("[EXULU] /litellm proxy failed", err);
      if (!res.headersSent) {
        res.status(502).json({
          detail: err instanceof Error ? err.message : "LiteLLM proxy failed.",
        });
      } else {
        res.end();
      }
    }
  });

  /**
   * GET /contexts/:contextId/items/:itemId/export?field=<name>&format=docx|pdf
   * Generic "download as Word/PDF" for any ExuluContext field of type
   * "markdown" (e.g. a training guide's `guide` field) — works for any
   * context, not just one specific one, since it only needs the field's
   * declared type. Access to the item itself still goes through the
   * context's own getItems(), so the same RBAC rules apply as everywhere
   * else the item is readable.
   */
  app.get("/contexts/:contextId/items/:itemId/export", async (req: Request, res: Response) => {
    const authenticationResult = await requestValidators.authenticate(req);
    if (!authenticationResult.user?.id) {
      res.status(authenticationResult.code || 401).json({ detail: authenticationResult.message });
      return;
    }
    const user = authenticationResult.user;

    if (req.params.contextId !== "transcriptions" && !hasKnowledgeReadAccess(user)) {
      res.status(403).json({ detail: "Knowledge read access required." });
      return;
    }
    const formatParam = req.query.format;
    const format: ExportFormat | null =
      formatParam === "docx" || formatParam === "pdf" ? formatParam : null;
    if (!format) {
      res.status(400).json({ detail: "Query param 'format' must be 'docx' or 'pdf'." });
      return;
    }

    const context = contexts?.find((c) => c.id === req.params.contextId);
    if (!context) {
      res.status(404).json({ detail: "Context not found." });
      return;
    }

    const fieldName = typeof req.query.field === "string" ? req.query.field : undefined;
    const field = fieldName
      ? context.fields?.find((f) => f.name === fieldName)
      : undefined;
    if (!field || field.type !== "markdown") {
      res.status(400).json({
        detail: "Query param 'field' must name a field of type 'markdown' on this context.",
      });
      return;
    }

    const [item] = await context.getItems({
      filters: [{ id: { eq: req.params.itemId } }],
      fields: ["name", fieldName as string],
      user,
      role: user.role?.id,
    });
    if (!item) {
      res.status(404).json({ detail: "Item not found, or you do not have access to it." });
      return;
    }

    const markdown = item[fieldName as string];
    if (!markdown || typeof markdown !== "string") {
      res.status(404).json({ detail: `Field '${fieldName}' is empty for this item.` });
      return;
    }

    try {
      const bytes = await exportMarkdown(markdown, format);
      const filename = exportFilename(item.name ?? "export", field.name, format);
      res.setHeader("Content-Type", exportContentType(format));
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${encodeURIComponent(filename)}"`,
      );
      res.send(bytes);
    } catch (err) {
      console.error("[EXULU] markdown export failed", err);
      res.status(500).json({ detail: "Export failed." });
    }
  });

  // ─────────────────────────── Tag budgets ───────────────────────────
  // Budgets are LiteLLM tag budgets on the stable *_id_* tags. LiteLLM is the
  // source of truth (live spend + limits); only the global-default settings
  // live in Postgres. Access is gated by super_admin or the budget_management
  // role scope. See budget-service.ts / admin-client.ts.

  const BUDGET_ENTITY_TABLES: Record<BudgetEntityType, string> = {
    user: "users",
    role: "roles",
    team: "teams",
    project: "projects",
    agent: "agents",
    // `routine` is the user-facing name for workflow_templates rows (Phase 3.3.2).
    // The tag is emitted as `routine_id_<uuid>` from buildTags() at the workflow
    // job runner callsites; this allow-list lets /admin/budgets PUT/DELETE
    // accept entityType=routine and budgetTagFor() derives the matching tag.
    routine: "workflow_templates",
  };
  const BUDGET_ALLOWED_DURATIONS = new Set<BudgetDuration>(["1d", "7d", "30d"]);

  const parseBudgetEntityType = (raw: string | undefined): BudgetEntityType | null =>
    raw && raw in BUDGET_ENTITY_TABLES ? (raw as BudgetEntityType) : null;

  const parseBudgetBody = (
    body: any,
  ): { max_budget: number; budget_duration: BudgetDuration; budget_reset_at?: string } | null => {
    const max_budget = Number(body?.max_budget);
    const budget_duration = String(body?.budget_duration ?? "") as BudgetDuration;
    if (!Number.isFinite(max_budget) || max_budget <= 0) return null;
    if (!BUDGET_ALLOWED_DURATIONS.has(budget_duration)) return null;
    const reset = parseResetAt(body?.budget_reset_at);
    if (!reset.valid) return null;
    return { max_budget, budget_duration, budget_reset_at: reset.value };
  };

  const parseBudgetSettingsBody = (body: any): BudgetSettings | null => {
    if (!body || typeof body !== "object") return null;
    const g = body.global_user_budget ?? {};
    const max_budget = Number(g.max_budget);
    const budget_duration = String(g.budget_duration ?? "30d") as BudgetDuration;
    if (!BUDGET_ALLOWED_DURATIONS.has(budget_duration)) return null;
    // When the default is enabled, a positive amount is required.
    if (g.enabled && (!Number.isFinite(max_budget) || max_budget <= 0)) return null;
    return {
      global_user_budget: {
        enabled: !!g.enabled,
        max_budget: Number.isFinite(max_budget) ? max_budget : 0,
        budget_duration,
      },
      show_user_budget_in_chat: !!body.show_user_budget_in_chat,
      user_budget_display:
        body.user_budget_display === "percent" ? "percent" : "amount",
    };
  };

  /**
   * Authenticate and require budget access. `required: "write"` is satisfied by
   * super_admin or role.budget_management === "write"; `"read"` additionally
   * accepts role.budget_management === "read". Writes the error response and
   * returns null when not allowed.
   */
  const authorizeBudgetAccess = async (
    req: Request,
    res: Response,
    required: "read" | "write",
  ): Promise<{ user: any; db: Knex } | null> => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return null;
    }
    const user = authResult.user;
    const scope = user.role?.budget_management;
    const allowed =
      user.super_admin ||
      scope === "write" ||
      (required === "read" && scope === "read");
    if (!allowed) {
      res.status(403).json({ detail: "Budget management access required." });
      return null;
    }
    const { db } = await postgresClient();
    return { user, db };
  };

  // Settings (registered before /:entityType so "settings" isn't captured as a type).
  app.get("/admin/budgets/settings", async (req: Request, res: Response) => {
    const auth = await authorizeBudgetAccess(req, res, "read");
    if (!auth) return;
    res.status(200).json({ settings: await getBudgetSettings() });
  });

  app.put("/admin/budgets/settings", async (req: Request, res: Response) => {
    const auth = await authorizeBudgetAccess(req, res, "write");
    if (!auth) return;
    const parsed = parseBudgetSettingsBody(req.body);
    if (!parsed) {
      res.status(400).json({ detail: "Invalid budget settings." });
      return;
    }
    res.status(200).json({ settings: await setBudgetSettings(parsed) });
  });

  // Invalidates every personal token issued to the caller before now.
  app.post("/me/tokens/invalidate", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }
    try {
      const { db } = await postgresClient();
      const result = await invalidateOwnTokens(db, authResult.user);
      res.status(result.status).json(result.body);
    } catch (error) {
      console.error("[EXULU] Could not invalidate tokens:", error);
      res.status(500).json({ detail: "Could not invalidate tokens." });
    }
  });

  // Self-view: the caller's own budget, for the in-chat indicator. Returns
  // null unless show_user_budget_in_chat is on and the user has a budget.
  app.get("/me/budget", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }
    res.status(200).json({ budget: await getUserBudgetView(authResult.user.id) });
  });

  /**
   * The caller's own usage detail (daily + per-model) for the /settings Usage
   * section. Same visibility gate as /me/budget: `usage: null` when the
   * "show budget status in chat" setting is off. Spec:
   * frontend/docs/superpowers/specs/2026-07-16-personal-usage-details-design.md
   */
  app.get("/me/usage", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const window = resolveUsageWindow(req.query.start_date, req.query.end_date);
    if (!window) {
      res.status(400).json({
        detail:
          "start_date and end_date must be YYYY-MM-DD or ISO datetimes, with start_date <= end_date.",
      });
      return;
    }

    try {
      res
        .status(200)
        .json({ usage: await getMyUsageView(authResult.user.id, window) });
    } catch (err) {
      if (err instanceof LiteLLMAdminError) {
        res.status(502).json({ detail: err.message });
        return;
      }
      console.error("[EXULU] /me/usage failed", err);
      res.status(500).json({
        detail: err instanceof Error ? err.message : "Usage query failed.",
      });
    }
  });

  // Bulk upsert (registered before /:entityType/:entityId so "bulk" isn't an id).
  app.put(
    "/admin/budgets/:entityType/bulk",
    async (req: Request, res: Response) => {
      const auth = await authorizeBudgetAccess(req, res, "write");
      if (!auth) return;
      const entityType = parseBudgetEntityType(req.params.entityType);
      if (!entityType) {
        res.status(400).json({ detail: "Invalid entity type." });
        return;
      }
      const body = parseBudgetBody(req.body);
      if (!body) {
        res.status(400).json({ detail: "Invalid budget (max_budget, budget_duration, budget_reset_at)." });
        return;
      }
      const entityIds: unknown[] = Array.isArray(req.body?.entityIds)
        ? req.body.entityIds
        : [];
      if (entityIds.length === 0) {
        res.status(400).json({ detail: "entityIds must be a non-empty array." });
        return;
      }
      const results: { entityId: string; ok: boolean; error?: string }[] = [];
      for (const id of entityIds) {
        const tag = budgetTagFor(entityType, id as string | number);
        try {
          await upsertBudget(tag, body.max_budget, body.budget_duration, body.budget_reset_at);
          results.push({ entityId: String(id), ok: true });
        } catch (err) {
          results.push({
            entityId: String(id),
            ok: false,
            error: err instanceof Error ? err.message : "Failed.",
          });
        }
      }
      res.status(200).json({ results });
    },
  );

  // Reads (overview + per-entity status) are served by the GraphQL `budget`
  // field on each entity type — see finalizeRequestedFields / getTagBudgetMap.
  // Only mutations live here as REST.

  // Upsert a single entity budget.
  app.put(
    "/admin/budgets/:entityType/:entityId",
    async (req: Request, res: Response) => {
      const auth = await authorizeBudgetAccess(req, res, "write");
      if (!auth) return;
      const entityType = parseBudgetEntityType(req.params.entityType);
      if (!entityType) {
        res.status(400).json({ detail: "Invalid entity type." });
        return;
      }
      const body = parseBudgetBody(req.body);
      if (!body) {
        res.status(400).json({ detail: "Invalid budget (max_budget, budget_duration, budget_reset_at)." });
        return;
      }
      const tag = budgetTagFor(entityType, req.params.entityId ?? "");
      try {
        await upsertBudget(tag, body.max_budget, body.budget_duration, body.budget_reset_at);
        const info = await tagInfo([tag]);
        res.status(200).json({ budget: info[tag] ?? null });
      } catch (err) {
        res.status(502).json({
          detail: err instanceof Error ? err.message : "Failed to save budget.",
        });
      }
    },
  );

  // Delete a single entity budget.
  app.delete(
    "/admin/budgets/:entityType/:entityId",
    async (req: Request, res: Response) => {
      const auth = await authorizeBudgetAccess(req, res, "write");
      if (!auth) return;
      const entityType = parseBudgetEntityType(req.params.entityType);
      if (!entityType) {
        res.status(400).json({ detail: "Invalid entity type." });
        return;
      }
      const tag = budgetTagFor(entityType, req.params.entityId ?? "");
      try {
        await tagDelete(tag);
        invalidateBudgetCaches(tag);
        res.status(204).end();
      } catch (err) {
        res.status(502).json({
          detail: err instanceof Error ? err.message : "Failed to delete budget.",
        });
      }
    },
  );

  // ─────────────────────────── Analytics (LiteLLM tag-activity proxy) ───────────────────────────
  // Single source of truth for /analytics and Today's Vitals (Home).
  // Frontend NEVER hits LiteLLM directly; the master key stays server-side.
  // Auth gate is SA-only — matches the nav-config "analytics" predicate
  // can(rightsUser, "super_admin"). When a role-scoped analytics right ships,
  // extend `authorizeAnalyticsAccess` (do not bolt onto budget_management).

  /** Known Exulu tag prefixes — informational only (frontend hydrates names). */
  const KNOWN_TAG_PREFIXES = [
    "user_id_",
    "user_name_",
    "role_id_",
    "role_name_",
    "project_id_",
    "project_name_",
    "agent_id_",
    "agent_name_",
    "team_id_",
    "team_name_",
    "routine_id_",
    "routine_name_",
  ] as const;

  /** Hard cap on byTag[] row count to keep payloads bounded. */
  const BY_TAG_MAX_ROWS = 50;

  const authorizeAnalyticsAccess = async (
    req: Request,
    res: Response,
  ): Promise<{ user: any } | null> => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return null;
    }
    if (!authResult.user.super_admin) {
      res.status(403).json({ detail: "Analytics access required." });
      return null;
    }
    return { user: authResult.user };
  };

  const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
  /** Accepts YYYY-MM-DD verbatim or any ISO datetime; returns YYYY-MM-DD. */
  const normaliseDateParam = (raw: unknown): string | null => {
    if (typeof raw !== "string" || raw.length === 0) return null;
    if (DATE_ONLY_RE.test(raw)) return raw;
    // ISO datetime (e.g. resolveWindow(lens).from === "2026-06-15T00:00:00.000Z")
    const dt = new Date(raw);
    if (Number.isNaN(dt.getTime())) return null;
    return dt.toISOString().slice(0, 10);
  };

  const parsePositiveInt = (
    raw: unknown,
    fallback: number,
    max: number,
  ): number | null => {
    if (raw === undefined || raw === null || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > max) {
      return null;
    }
    return n;
  };

  const matchTagPrefix = (
    tagName: string,
  ): { prefix: string | null; remainder: string | null } => {
    for (const p of KNOWN_TAG_PREFIXES) {
      if (tagName.startsWith(p)) {
        return { prefix: p, remainder: tagName.slice(p.length) };
      }
    }
    return { prefix: null, remainder: null };
  };

  const numberOrZero = (raw: unknown): number => {
    const n = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(n) ? n : 0;
  };

  const pickMetric = (
    metrics: Record<string, unknown> | undefined,
    keys: string[],
  ): number => {
    if (!metrics) return 0;
    for (const k of keys) {
      const v = metrics[k];
      if (v !== undefined && v !== null) return numberOrZero(v);
    }
    return 0;
  };

  /**
   * Canonical dedupe prefix for totals math. buildTags() emits user_id_<n>
   * for every authenticated LLM call (resolve-model.ts:120, routes.ts:2066),
   * so restricting totals to this single prefix counts each event exactly
   * once. Any future callsite that omits user_id will under-report (auditable)
   * rather than overcount.
   */
  const CANONICAL_DEDUPE_PREFIX = "user_id_";

  /** Project raw LiteLLM response into Exulu's stable analytics shape. */
  const projectTagActivity = (
    raw: any,
    window: { start_date: string; end_date: string },
    tagPrefix: string | null,
  ) => {
    // LiteLLM's response shape is intentionally tolerant — we accept
    //   { results: [...], metadata: {...} }
    // or { daily_spend: [...], totals: {...} }
    // (the proxy version has churned). The projection below reads optionally
    // and zero-fills missing fields rather than throwing.
    const results: any[] = Array.isArray(raw?.results)
      ? raw.results
      : Array.isArray(raw)
        ? raw
        : [];
    const metadata = raw?.metadata ?? raw?.meta ?? {};

    // ─── Dedup invariant ───────────────────────────────────────────────────
    // LiteLLM's /tag/daily/activity returns ONE row per date with aggregate
    // metrics across the supplied `tags` set — NOT one row per (tag, date).
    // Per-tag breakdown lives nested under `row.breakdown.entities`. Because
    // we always forward a single-dimension tag set (e.g. all user_id_* tags
    // for canonical totals, or all agent_id_* tags for breakdown), LiteLLM
    // already gives us deduplicated event-level metrics — no row-level
    // dedup filter required here.
    //
    // The dedupePrefix is still echoed back to the client as a contract
    // marker (frontend can verify which prefix the totals reflect) and is
    // used to seed the byTag map.id/name parsing.
    const dedupePrefix: string = tagPrefix ?? CANONICAL_DEDUPE_PREFIX;

    // ─── daily[] — sum across all tags per date ───
    const dailyMap = new Map<string, {
      date: string;
      spend: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      successful_requests: number;
      failed_requests: number;
      api_requests: number;
    }>();

    // ─── byTag[] — keyed by tag.name across all dates ───
    const tagMap = new Map<string, {
      tag: string;
      prefix: string | null;
      id: string | null;
      name: string | null;
      spend: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      successful_requests: number;
      failed_requests: number;
      api_requests: number;
    }>();

    // ─── byModel[] — keyed by model across all tags + dates ───
    const modelMap = new Map<string, {
      model: string;
      spend: number;
      total_tokens: number;
      successful_requests: number;
      failed_requests: number;
    }>();

    // ─── byTagByDay[] — keyed by `${tag}|${date}`, per-(tag,date) cells ───
    // Powers the client-side CSV pivot export (analytics-<dim>-<measure>.csv).
    // Intentionally NOT deduped by dedupePrefix: the CSV is a per-tag
    // breakdown — each tag is its own row in the export, so multi-counting
    // across prefixes is not a concern (a user_id_X row and an agent_id_Y row
    // each represent the same event from different dimensional axes; the
    // export pivots within a single dimension at a time).
    const byTagByDayMap = new Map<string, {
      tag: string;
      date: string;
      spend: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      successful_requests: number;
      failed_requests: number;
      api_requests: number;
    }>();

    const addToDaily = (date: string, m: Record<string, unknown>) => {
      const cur = dailyMap.get(date) ?? {
        date,
        spend: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        successful_requests: 0,
        failed_requests: 0,
        api_requests: 0,
      };
      cur.spend += pickMetric(m, ["spend"]);
      cur.prompt_tokens += pickMetric(m, ["prompt_tokens"]);
      cur.completion_tokens += pickMetric(m, ["completion_tokens"]);
      cur.total_tokens += pickMetric(m, ["total_tokens", "tokens"]);
      cur.successful_requests += pickMetric(m, [
        "successful_requests",
        "api_requests",
      ]);
      cur.failed_requests += pickMetric(m, ["failed_requests"]);
      cur.api_requests += pickMetric(m, ["api_requests"]);
      dailyMap.set(date, cur);
    };

    const addToTag = (tagName: string, m: Record<string, unknown>) => {
      const cur = tagMap.get(tagName);
      if (cur) {
        cur.spend += pickMetric(m, ["spend"]);
        cur.prompt_tokens += pickMetric(m, ["prompt_tokens"]);
        cur.completion_tokens += pickMetric(m, ["completion_tokens"]);
        cur.total_tokens += pickMetric(m, ["total_tokens", "tokens"]);
        cur.successful_requests += pickMetric(m, [
          "successful_requests",
          "api_requests",
        ]);
        cur.failed_requests += pickMetric(m, ["failed_requests"]);
        cur.api_requests += pickMetric(m, ["api_requests"]);
        return;
      }
      const { prefix, remainder } = matchTagPrefix(tagName);
      const isIdPrefix = prefix?.endsWith("_id_") ?? false;
      const isNamePrefix = prefix?.endsWith("_name_") ?? false;
      tagMap.set(tagName, {
        tag: tagName,
        prefix,
        id: isIdPrefix ? remainder : null,
        name: isNamePrefix ? remainder : null,
        spend: pickMetric(m, ["spend"]),
        prompt_tokens: pickMetric(m, ["prompt_tokens"]),
        completion_tokens: pickMetric(m, ["completion_tokens"]),
        total_tokens: pickMetric(m, ["total_tokens", "tokens"]),
        successful_requests: pickMetric(m, [
          "successful_requests",
          "api_requests",
        ]),
        failed_requests: pickMetric(m, ["failed_requests"]),
        api_requests: pickMetric(m, ["api_requests"]),
      });
    };

    const addToTagByDay = (
      tagName: string,
      date: string,
      m: Record<string, unknown>,
    ) => {
      const key = `${tagName}|${date}`;
      const cur = byTagByDayMap.get(key) ?? {
        tag: tagName,
        date,
        spend: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        successful_requests: 0,
        failed_requests: 0,
        api_requests: 0,
      };
      cur.spend += pickMetric(m, ["spend"]);
      cur.prompt_tokens += pickMetric(m, ["prompt_tokens"]);
      cur.completion_tokens += pickMetric(m, ["completion_tokens"]);
      cur.total_tokens += pickMetric(m, ["total_tokens", "tokens"]);
      cur.successful_requests += pickMetric(m, [
        "successful_requests",
        "api_requests",
      ]);
      cur.failed_requests += pickMetric(m, ["failed_requests"]);
      cur.api_requests += pickMetric(m, ["api_requests"]);
      byTagByDayMap.set(key, cur);
    };

    const addToModel = (modelName: string, m: Record<string, unknown>) => {
      const cur = modelMap.get(modelName) ?? {
        model: modelName,
        spend: 0,
        total_tokens: 0,
        successful_requests: 0,
        failed_requests: 0,
      };
      cur.spend += pickMetric(m, ["spend"]);
      cur.total_tokens += pickMetric(m, ["total_tokens", "tokens"]);
      cur.successful_requests += pickMetric(m, [
        "successful_requests",
        "api_requests",
      ]);
      cur.failed_requests += pickMetric(m, ["failed_requests"]);
      modelMap.set(modelName, cur);
    };

    for (const row of results) {
      const date = typeof row?.date === "string" ? row.date : null;
      if (!date) continue;

      const rowMetrics = (row?.metrics ?? {}) as Record<string, unknown>;
      // Some shapes embed totals directly on the row; treat the row itself as
      // a metrics bag too.
      const flatMetrics: Record<string, unknown> = {
        spend: row?.spend,
        prompt_tokens: row?.prompt_tokens,
        completion_tokens: row?.completion_tokens,
        total_tokens: row?.total_tokens ?? row?.tokens,
        successful_requests: row?.successful_requests,
        failed_requests: row?.failed_requests,
        api_requests: row?.api_requests,
      };
      const m = { ...flatMetrics, ...rowMetrics };

      // daily[] — one entry per date with aggregate metrics (LiteLLM has
      // already deduplicated across the supplied tag set).
      addToDaily(date, m);

      const breakdown = (row?.breakdown ?? {}) as Record<string, unknown>;

      // byTag[] + byTagByDay[] — per-tag breakdown lives under
      // breakdown.entities (the row itself has no `tag` field). Each entry
      // is keyed by tag name with its own metrics bag.
      const entities = (breakdown?.entities ?? {}) as
        | Record<string, { metrics?: Record<string, unknown>; [k: string]: unknown }>
        | undefined;
      if (entities && typeof entities === "object") {
        for (const [tagName, ed] of Object.entries(entities)) {
          const em = (ed?.metrics ?? ed) as Record<string, unknown>;
          addToTag(tagName, em);
          addToTagByDay(tagName, date, em);
        }
      }

      // byModel[] — under breakdown.models (key = model name).
      const modelsBreakdown = (breakdown?.models ?? row?.models ?? {}) as
        | Record<string, { metrics?: Record<string, unknown>; [k: string]: unknown }>
        | undefined;
      if (modelsBreakdown && typeof modelsBreakdown === "object") {
        for (const [modelName, mb] of Object.entries(modelsBreakdown)) {
          const mm = (mb?.metrics ?? mb) as Record<string, unknown>;
          addToModel(modelName, mm);
        }
      }
    }

    // ─── totals — prefer metadata.total_* (LiteLLM's canonical aggregate,
    // already deduped within the supplied tag set). Fall back to summing
    // dailyMap if metadata is missing.
    const metaHasTotals =
      metadata?.total_spend !== undefined ||
      metadata?.total_tokens !== undefined ||
      metadata?.total_api_requests !== undefined;
    const totals: {
      spend: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      successful_requests: number;
      failed_requests: number;
      api_requests: number;
      cache_read_input_tokens: number;
      cache_creation_input_tokens: number;
    } = {
      spend: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      successful_requests: 0,
      failed_requests: 0,
      api_requests: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    if (metaHasTotals) {
      totals.spend = pickMetric(metadata, ["total_spend"]);
      totals.prompt_tokens = pickMetric(metadata, ["total_prompt_tokens"]);
      totals.completion_tokens = pickMetric(metadata, ["total_completion_tokens"]);
      totals.total_tokens = pickMetric(metadata, ["total_tokens"]);
      totals.successful_requests = pickMetric(metadata, ["total_successful_requests"]);
      totals.failed_requests = pickMetric(metadata, ["total_failed_requests"]);
      totals.api_requests = pickMetric(metadata, ["total_api_requests"]);
      totals.cache_read_input_tokens = pickMetric(metadata, ["total_cache_read_input_tokens"]);
      totals.cache_creation_input_tokens = pickMetric(metadata, ["total_cache_creation_input_tokens"]);
    } else {
      for (const d of dailyMap.values()) {
        totals.spend += d.spend;
        totals.prompt_tokens += d.prompt_tokens;
        totals.completion_tokens += d.completion_tokens;
        totals.total_tokens += d.total_tokens;
        totals.successful_requests += d.successful_requests;
        totals.failed_requests += d.failed_requests;
        totals.api_requests += d.api_requests;
      }
    }

    const daily = [...dailyMap.values()].sort((a, b) =>
      a.date.localeCompare(b.date),
    );
    const byTagFull = [...tagMap.values()].sort((a, b) => b.spend - a.spend);
    const truncated = byTagFull.length > BY_TAG_MAX_ROWS;
    const byTag = truncated ? byTagFull.slice(0, BY_TAG_MAX_ROWS) : byTagFull;
    const byTagByDay = [...byTagByDayMap.values()].sort((a, b) =>
      a.tag === b.tag ? a.date.localeCompare(b.date) : a.tag.localeCompare(b.tag),
    );
    const byModel = [...modelMap.values()].sort((a, b) => b.spend - a.spend);

    const page = numberOrZero(metadata?.page ?? raw?.page) || 1;
    const total_pages = numberOrZero(
      metadata?.total_pages ?? raw?.total_pages,
    ) || 1;
    const total_count = numberOrZero(
      metadata?.total_count ?? raw?.total_count,
    );
    const has_more = Boolean(metadata?.has_more ?? raw?.has_more ?? false);

    return {
      window,
      totals,
      daily,
      byTag,
      byTagByDay,
      byModel,
      pagination: {
        page,
        total_pages,
        total_count,
        has_more,
      },
      tagPrefix,
      // Echo the prefix that actually drove dedupe so the frontend can verify
      // the dedupe contract held (matches CANONICAL_DEDUPE_PREFIX when the
      // caller did not scope the query).
      dedupePrefix,
      truncated,
    };
  };

  app.get(
    "/admin/litellm/tag-activity",
    async (req: Request, res: Response) => {
      const auth = await authorizeAnalyticsAccess(req, res);
      if (!auth) return;

      const start_date = normaliseDateParam(req.query.start_date);
      const end_date = normaliseDateParam(req.query.end_date);
      if (!start_date || !end_date) {
        res.status(400).json({
          detail: "start_date and end_date are required (YYYY-MM-DD or ISO).",
        });
        return;
      }

      const page = parsePositiveInt(req.query.page, 1, 1_000_000);
      if (page == null) {
        res.status(400).json({ detail: "page must be >=1." });
        return;
      }

      const tagsCsv =
        typeof req.query.tags === "string" && req.query.tags.length > 0
          ? req.query.tags
          : null;
      const tagPrefixRaw =
        typeof req.query.tag_prefix === "string" && req.query.tag_prefix.length > 0
          ? req.query.tag_prefix
          : null;
      const model =
        typeof req.query.model === "string" && req.query.model.length > 0
          ? req.query.model
          : undefined;
      const excludeTeamTagsRaw = req.query.exclude_team_tags;
      const excludeTeamTags =
        excludeTeamTagsRaw === "true"
          ? true
          : excludeTeamTagsRaw === "false"
            ? false
            : undefined;

      try {
        // tag_prefix is Exulu sugar — we translate it to a concrete tags CSV
        // via /tag/list (NOT budget-only — /tag/list returns every emitted
        // tag, both budgeted user_id_1 and ad-hoc user_name_*). LiteLLM's
        // /tag/daily/activity REQUIRES tags to return per-(tag, date) rows;
        // when called without a tags filter it returns aggregate rows with
        // no `tag` field, which makes the per-row dedup filter reject every
        // row and totals fall to zero (3.3.4 regression). So we always
        // forward concrete tag names. If tagsCsv is also provided we
        // intersect (the explicit list narrowed by the prefix).
        let tags: string[] | undefined;
        let echoedPrefix: string | null = null;
        if (tagPrefixRaw) {
          const { sanitisedPrefix, names } = await listTagsByPrefix(tagPrefixRaw);
          echoedPrefix = sanitisedPrefix || null;
          const fromPrefix = names;
          if (tagsCsv) {
            const explicit = tagsCsv
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean);
            const allowed = new Set(fromPrefix);
            tags = explicit.filter((t) => allowed.has(t));
          } else {
            tags = fromPrefix;
          }
          if (tags.length === 0) {
            // No tags match the prefix in this LiteLLM instance — return an
            // empty payload rather than calling /tag/daily/activity (which
            // would mis-attribute by returning unfiltered aggregates).
            res.status(200).json({
              window: { start_date, end_date },
              totals: {
                spend: 0,
                prompt_tokens: 0,
                completion_tokens: 0,
                total_tokens: 0,
                successful_requests: 0,
                failed_requests: 0,
                api_requests: 0,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
              },
              daily: [],
              byTag: [],
              byTagByDay: [],
              byModel: [],
              pagination: {
                page,
                total_pages: 1,
                total_count: 0,
                has_more: false,
              },
              tagPrefix: echoedPrefix,
              dedupePrefix: echoedPrefix ?? "user_id_",
              truncated: false,
            });
            return;
          }
        } else if (tagsCsv) {
          tags = tagsCsv
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean);
        }

        // LiteLLM_DailyTagSpend has one row per (tag, date). Passing a
        // small page_size (default 50) cuts off historical days when there
        // are many tags — e.g. 17 user_id_ tags × page_size=50 yields only
        // ~3 days of results. Calculate the minimum page_size to cover the
        // full window and cap at 10 000 to keep payloads bounded.
        const daysInRange =
          Math.round(
            (new Date(end_date).getTime() - new Date(start_date).getTime()) /
              (1000 * 60 * 60 * 24),
          ) + 1;
        const numTags = tags ? tags.length : 1;
        const litellmPageSize = Math.min(daysInRange * numTags + 100, 10_000);

        const raw = await getTagDailyActivity({
          startDate: start_date,
          endDate: end_date,
          tags,
          model,
          page: 1,
          pageSize: litellmPageSize,
          excludeTeamTags,
        });

        const projected = projectTagActivity(
          raw,
          { start_date, end_date },
          echoedPrefix,
        );
        res.status(200).json(projected);
      } catch (err) {
        if (err instanceof LiteLLMAdminError) {
          res
            .status(502)
            .json({ detail: err.message });
          return;
        }
        console.error("[EXULU] /admin/litellm/tag-activity failed", err);
        res.status(500).json({
          detail: err instanceof Error ? err.message : "Analytics query failed.",
        });
      }
    },
  );

  if (
    config?.fileUploads &&
    config?.fileUploads?.s3region &&
    config?.fileUploads?.s3key &&
    config?.fileUploads?.s3secret &&
    config?.fileUploads?.s3Bucket
  ) {
    await createUppyRoutes(app, config);
  } else {
    console.log(
      "[EXULU] skipping uppy file upload routes, because no S3 compatible region, key or secret is set in ExuluApp instance.",
    );
  }

  app.get("/config", async (req: Request, res: Response) => {
    res.status(200).json({
      message: "Config fetched successfully.",
      config: {
        workers: {
          enabled: config?.workers?.enabled || false,
        },
      },
    });
  });

  // DEPRECATED: superseded by /litellm/:project/v1/messages. Kept as a
  // compatibility shim for external API consumers that integrated against
  // the old path. The :agent param is no longer used — the request is
  // rewritten and re-routed through the LiteLLM passthrough, which performs
  // auth, project access control, and cost-attribution tagging. New
  // integrations should call /litellm/:project/v1/messages directly.
  app.use("/gateway/anthropic/:agent/:project", (req, res) => {
    console.warn("[EXULU] DEPRECATED: Received a request to /gateway/anthropic/:agent/:project, this is a deprecated path and will be removed in a future version. Please use /litellm/:project instead.");
    // With app.use(path, ...), Express strips the mount path from req.url,
    // so req.url here is the suffix after /gateway/anthropic/:agent/:project.
    const suffix = req.url;
    req.url = `/litellm/${encodeURIComponent(req.params.project)}${suffix}`;
    // `app.handle` is the documented entry point for re-running the router
    // against a rewritten URL but is not exposed on Express's public types.
    (app as unknown as { handle: (req: Request, res: Response) => void }).handle(req, res);
  });

  // ─── Skills File Management ──────────────────────────────────────────────────

  type SkillFileNode = {
    name: string;
    path: string;
    key: string;
    type: "file" | "folder";
    size?: number;
    lastModified?: Date;
    children?: SkillFileNode[];
  };

  /**
   * Reconstruct a virtual folder tree from a flat list of S3 file objects.
   * S3 keys are relative to a given prefix which is stripped before building
   * the tree, so each node's `path` is relative to the skill version root.
   */
  function buildFileTree(files: S3FileObject[], stripPrefix: string): SkillFileNode {
    const root: SkillFileNode = { name: "/", path: "/", key: "", type: "folder", children: [] };

    for (const file of files) {
      const relativePath = file.key.startsWith(stripPrefix)
        ? file.key.slice(stripPrefix.length)
        : file.key;

      const parts = relativePath.split("/").filter(Boolean);
      let current = root;

      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        const isFile = i === parts.length - 1;
        const existingChild = current.children?.find((c) => c.name === part);

        if (existingChild) {
          current = existingChild;
        } else {
          const nodePath = "/" + parts.slice(0, i + 1).join("/");
          const node: SkillFileNode = isFile
            ? {
              name: part,
              path: nodePath,
              key: file.key,
              type: "file",
              size: file.size,
              lastModified: file.lastModified,
            }
            : { name: part, path: nodePath, key: "", type: "folder", children: [] };

          current.children = current.children ?? [];
          current.children.push(node);
          current = node;
        }
      }
    }

    return root;
  }

  /**
   * GET /skills/agent/bootstrap — PUBLIC (no auth)
   * Returns a zip containing the generic imp-skills bootstrap skill so any
   * agent client can self-install it without a logged-in session. The content
   * is embedded as TypeScript string constants (no loose files in dist).
   * NOTE: This literal path must remain BEFORE /skills/registry to avoid param capture.
   */
  // The skills bundled with the backend (src/skills/bundled/**) go into this
  // instance's skill library once, as public registry entries; a changed
  // bundle becomes a new version. Idempotent, and never blocks the boot.
  void (async () => {
    const { db } = await postgresClient();
    await seedBundledSkills({ db, config });
  })().catch((err) => console.error("[SKILLS] seeding the bundled skills failed", err));

  app.get("/skills/agent/bootstrap", async (_req: Request, res: Response) => {
    try {
      const zip = new JSZip();
      zip.file("imp-skills/SKILL.md", BOOTSTRAP_SKILL_MD);
      zip.file("imp-skills/references/clients.json", BOOTSTRAP_CLIENTS_JSON);
      // The helper script the agent invokes (unix-executable bit set so a
      // direct `./scripts/imp` also works; the skill documents `sh <path>`).
      zip.file("imp-skills/scripts/imp", BOOTSTRAP_IMP_SH, {
        unixPermissions: 0o755,
      });
      const buffer = await zip.generateAsync({
        type: "nodebuffer",
        platform: "UNIX",
      });
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", 'attachment; filename="imp-skills.zip"');
      res.send(buffer);
    } catch (err: any) {
      console.error("[SKILLS] Failed to build bootstrap zip", err);
      res.status(500).json({ detail: "Failed to build bootstrap skill." });
    }
  });

  /**
   * GET /skills/registry?tag=<tag>
   * Agent-facing catalog of skills the caller may read. Addresses skills by
   * name (unique). RBAC-filtered via canAccessSkill.
   * NOTE: This literal path must remain BEFORE any /skills/registry/:name param
   * routes (added in later tasks) to prevent param capture.
   */
  app.get("/skills/registry", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }
    const { db } = await postgresClient();
    const tag = typeof req.query.tag === "string" ? req.query.tag : undefined;
    const all = await db("skills").select("*");
    const readable = await filterReadableSkills(db, all, authResult.user);
    const skills = readable
      .filter((s) => {
        if (!tag) return true;
        const tags = Array.isArray(s.tags) ? s.tags : [];
        return tags.includes(tag);
      })
      .map((s) => ({
        name: s.name,
        description: s.description ?? "",
        tags: Array.isArray(s.tags) ? s.tags : [],
        current_version: s.current_version ?? 1,
        updated_at: s.updatedAt ?? s.updated_at ?? null,
      }));
    res.json({ skills });
  });

  /**
   * GET /skills/registry/:name/download?version=latest|<N>
   * Streams a skill version as a .skill zip with a single wrapper folder
   * (<name>/) so it round-trips cleanly through the uploader.
   * NOTE: This route MUST remain BEFORE /skills/registry/:name so Express
   * matches the literal segment "download" instead of capturing it as :name.
   */
  app.get("/skills/registry/:name/download", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }
    const { db } = await postgresClient();
    const skill = await resolveSkillByName(db, req.params.name as string);
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }
    if (!(await canAccessSkill(db, skill, "read", authResult.user))) {
      res.status(403).json({ detail: "You don't have access to this skill." });
      return;
    }

    const vQuery = req.query.version;
    const version =
      !vQuery || vQuery === "latest" ? (skill.current_version ?? 1) : Number(vQuery);
    if (!Number.isFinite(version) || version < 1) {
      res.status(400).json({ detail: "Invalid version." });
      return;
    }

    const safeName =
      String(skill.name ?? "skill").replace(/[^a-zA-Z0-9-_]+/g, "-").replace(/^-+|-+$/g, "") ||
      "skill";
    const versionPrefix = `skills/${skill.id}/v${version}/`;
    const files = await listS3ObjectsByPrefix(versionPrefix, config);
    if (files.length === 0) {
      res.status(404).json({ detail: `Version v${version} has no files.` });
      return;
    }

    const zip = new JSZip();
    for (const file of files) {
      const idx = file.key.indexOf(versionPrefix);
      const rel = idx >= 0 ? file.key.slice(idx + versionPrefix.length) : file.key;
      if (!rel) continue;
      const bytes = await getS3ObjectBytes(file.key, config);
      zip.file(`${safeName}/${rel}`, bytes); // wrapper folder → unpacks to <name>/
    }
    const buffer = await zip.generateAsync({ type: "nodebuffer" });
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}.skill"`);
    res.send(buffer);
  });

  /**
   * POST /skills/registry/:name?visibility=public|private   (body: raw zip / .skill bytes)
   * Publish from an agent. New name -> create a skill at v1; `visibility` is
   * REQUIRED so the agent has to ask the user (it maps to rights_mode).
   * Existing name the caller can write -> append a new version (visibility is
   * ignored; manage access from the UI). 403 when the name exists but the
   * caller lacks write; 409 when it exists but the caller can't even read it
   * (don't leak existence details).
   */
  app.post("/skills/registry/:name", rawZip, async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }
    const name = req.params.name as string;
    const bytes = req.body as Buffer;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      res.status(400).json({ detail: "Empty body. Send the skill as a zip/.skill payload." });
      return;
    }

    const { db } = await postgresClient();
    const existing = await resolveSkillByName(db, name);

    if (existing) {
      const canWrite = await canAccessSkill(db, existing, "write", authResult.user);
      if (canWrite) {
        const nextVersion = (existing.current_version ?? 1) + 1;
        try {
          await extractBundleToVersion({ bytes, skillId: existing.id, version: nextVersion, config });
        } catch (err: any) {
          if (err instanceof BundleValidationError) {
            res.status(400).json({ detail: err.message });
            return;
          }
          console.error("[SKILLS] publish (new version) failed", err);
          res.status(500).json({ detail: "Failed to publish new version." });
          return;
        }
        const history = Array.isArray(existing.history) ? existing.history : [];
        await db("skills").where({ id: existing.id }).update({
          current_version: nextVersion,
          updatedAt: new Date().toISOString(),
          history: JSON.stringify([
            ...history,
            { version: nextVersion, created_at: new Date().toISOString(), label: "Published from agent" },
          ]),
        });
        res.json({ name, version: nextVersion, created: false });
        return;
      } else {
        const canRead = await canAccessSkill(db, existing, "read", authResult.user);
        if (!canRead) {
          res.status(409).json({ detail: "That name is unavailable." });
          return;
        }
        res.status(403).json({ detail: "You don't have write access to this skill." });
        return;
      }
    }

    // New skill: the caller must state the visibility explicitly so the
    // publishing agent is forced to ask the user instead of assuming one.
    const visibility = req.query.visibility;
    if (visibility !== "public" && visibility !== "private") {
      res.status(400).json({
        detail:
          "Missing or invalid 'visibility'. New skills require ?visibility=public or ?visibility=private — ask the user which they want.",
      });
      return;
    }
    const meta = await parseSkillFrontmatter(bytes);
    const skillId = randomUUID();
    try {
      await extractBundleToVersion({ bytes, skillId, version: 1, config });
    } catch (err: any) {
      if (err instanceof BundleValidationError) {
        res.status(400).json({ detail: err.message });
        return;
      }
      console.error("[SKILLS] publish (create) failed", err);
      res.status(500).json({ detail: "Failed to publish skill." });
      return;
    }
    try {
      await db("skills").insert({
        id: skillId,
        name,
        description: meta.description ?? "",
        s3folder: `skills/${skillId}`,
        tags: JSON.stringify([]),
        usage_count: 0,
        favorite_count: 0,
        current_version: 1,
        history: JSON.stringify([
          { version: 1, created_at: new Date().toISOString(), label: "Published from agent" },
        ]),
        rights_mode: visibility,
        created_by: authResult.user.id,
      });
    } catch (err: any) {
      // Unique-name race: someone created it between our lookup and insert.
      res.status(409).json({ detail: "That name is unavailable." });
      return;
    }
    res.json({ name, version: 1, created: true });
  });

  /**
   * GET /skills/registry/:name
   * Metadata for a single skill by name. RBAC-checked.
   */
  app.get("/skills/registry/:name", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }
    const { db } = await postgresClient();
    const skill = await resolveSkillByName(db, req.params.name as string);
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }
    if (!(await canAccessSkill(db, skill, "read", authResult.user))) {
      res.status(403).json({ detail: "You don't have access to this skill." });
      return;
    }
    res.json({
      name: skill.name,
      description: skill.description ?? "",
      tags: Array.isArray(skill.tags) ? skill.tags : [],
      current_version: skill.current_version ?? 1,
      history: Array.isArray(skill.history) ? skill.history : [],
    });
  });

  /**
   * POST /skills/:skillId/init
   * Called immediately after skillsCreateOne. Creates SKILL.md in S3 and
   * initialises the skill's s3folder, current_version, and history fields.
   */
  app.post("/skills/:skillId/init", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const { skillId } = req.params;
    const { name = "Skill", description = "" } = req.body;

    const skillMdContent = [
      `# ${name}`,
      "",
      description || "Describe what this skill does and when to use it.",
      "",
      "## Overview",
      "",
      "...",
      "",
      "## Usage",
      "",
      "...",
    ].join("\n");

    const s3Key = `skills/${skillId}/v1/SKILL.md`;

    const { db } = await postgresClient();
    // The row normally exists (skillsCreateOne ran first, stamping created_by),
    // and this route overwrites its SKILL.md and resets its version history.
    // An id with no row keeps its previous behaviour.
    const skill = await db("skills").where({ id: skillId }).first();
    if (skill && !(await ensureSkillWrite(db, skill, authResult.user, res))) return;

    try {
      await uploadFile(Buffer.from(skillMdContent, "utf-8"), s3Key, config, { contentType: "text/markdown" }, undefined, undefined, true);
    } catch (err: any) {
      console.error("[SKILLS] Failed to create SKILL.md in S3", err);
      res.status(500).json({ detail: "Failed to initialise skill folder in S3." });
      return;
    }

    await db("skills").where({ id: skillId }).update({
      s3folder: `skills/${skillId}`,
      current_version: 1,
      updatedAt: new Date().toISOString(),
      history: JSON.stringify([
        { version: 1, created_at: new Date().toISOString(), label: "Initial" },
      ]),
    });

    res.json({ version: 1, skillMdKey: s3Key });
  });

  /**
   * POST /skills/:skillId/upload-sign
   * Returns a presigned PUT URL for uploading a skill bundle (.zip or .md) to
   * a per-user staging area in S3. The frontend uploads directly to the URL
   * (via the existing Uppy AwsS3 flow), then calls /init-from-upload below to
   * trigger extraction.
   *
   * Body: { extension: ".zip" | ".md", contentType: string }
   * Response: { uploadUrl: string, stagingKey: string }
   */
  app.post("/skills/:skillId/upload-sign", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const { skillId } = req.params;
    const { extension, contentType } = req.body ?? {};

    if (extension !== ".zip" && extension !== ".md" && extension !== ".skill") {
      res.status(400).json({ detail: 'extension must be ".zip", ".md", or ".skill".' });
      return;
    }
    if (!contentType || typeof contentType !== "string") {
      res.status(400).json({ detail: "Missing contentType in request body." });
      return;
    }

    const { db } = await postgresClient();
    const skill = await db("skills").where({ id: skillId }).first();
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }
    if (!(await ensureSkillWrite(db, skill, authResult.user, res))) return;

    // Per-user staging path. The init-from-upload handler verifies the same
    // user owns the staging key, so users can't trigger extraction of someone
    // else's upload.
    const stagingKey = `user_${authResult.user.id}/skills/_staging/${randomUUID()}${extension}`;
    const fullKey = config.fileUploads?.s3prefix
      ? `${config.fileUploads.s3prefix.replace(/\/$/, "")}/${stagingKey}`
      : stagingKey;

    const uploadUrl = await getS3SignedUploadUrl(fullKey, contentType, config);
    res.json({ uploadUrl, stagingKey });
  });

  /**
   * POST /skills/:skillId/init-from-upload
   * Fetches a staged bundle from S3, extracts it (validates SKILL.md presence,
   * path safety, size + count caps), and uploads the contents to
   * skills/<skillId>/v1/. Updates the skill row with s3folder, current_version,
   * and history — mirroring what /init does for blank-create.
   *
   * Body: { stagingKey: string, isZip: boolean }
   * Response: { version: 1, filesCount: number }
   */
  app.post("/skills/:skillId/init-from-upload", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const skillId = req.params.skillId;
    if (!skillId) {
      res.status(400).json({ detail: "Missing skillId in path." });
      return;
    }
    const { stagingKey, isZip } = req.body ?? {};

    if (!stagingKey || typeof stagingKey !== "string") {
      res.status(400).json({ detail: "Missing stagingKey in request body." });
      return;
    }
    if (typeof isZip !== "boolean") {
      res.status(400).json({ detail: "Missing or invalid isZip in request body." });
      return;
    }

    // Authorization: the staging key must belong to the calling user. Without
    // this check, a malicious caller could trigger extraction of another
    // user's staged upload into their own skill.
    const expectedPrefix = `user_${authResult.user.id}/skills/_staging/`;
    if (!stagingKey.startsWith(expectedPrefix)) {
      res.status(403).json({ detail: "stagingKey does not belong to the authenticated user." });
      return;
    }

    const { db } = await postgresClient();
    const skill = await db("skills").where({ id: skillId }).first();
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }
    if (!(await ensureSkillWrite(db, skill, authResult.user, res))) return;

    // Fetch the staged bundle. getS3ObjectBytes prepends the s3prefix the
    // same way uploadFile / getS3ObjectContent do, so we pass the
    // pre-prefix stagingKey directly.
    const fullStagingKey = config.fileUploads?.s3prefix
      ? `${config.fileUploads.s3prefix.replace(/\/$/, "")}/${stagingKey}`
      : stagingKey;

    let bytes: Buffer;
    try {
      bytes = await getS3ObjectBytes(fullStagingKey, config);
    } catch (err: any) {
      console.error("[SKILLS] Failed to fetch staged bundle", err);
      res.status(500).json({ detail: "Failed to fetch staged bundle from S3." });
      return;
    }

    let result: { filesCount: number };
    try {
      result = await extractBundleToS3({ bytes, skillId, isZip, config });
    } catch (err: any) {
      // Extraction failed. Delete the skill row so the user can retry with
      // the same name (the alternative is hitting a unique-constraint error
      // on the second attempt). The row was created moments ago and contains
      // no real state — files haven't landed yet (extraction is pre-validated
      // so no partial S3 writes occur). Best-effort cleanup of the staging
      // key too.
      try {
        await db("skills").where({ id: skillId }).delete();
      } catch (cleanupErr: any) {
        console.warn(
          `[SKILLS] Failed to delete orphan skill row ${skillId} after extraction failure; user may need to delete it manually.`,
          cleanupErr,
        );
      }
      try {
        await deleteS3Object(fullStagingKey, config);
      } catch (cleanupErr: any) {
        console.warn(
          `[SKILLS] Failed to delete staging key ${fullStagingKey} after extraction failure; continuing.`,
          cleanupErr,
        );
      }

      if (err instanceof BundleValidationError) {
        res.status(400).json({ detail: err.message });
        return;
      }
      console.error("[SKILLS] Failed to extract bundle", err);
      res.status(500).json({ detail: "Failed to extract bundle." });
      return;
    }

    await db("skills").where({ id: skillId }).update({
      s3folder: `skills/${skillId}`,
      current_version: 1,
      updatedAt: new Date().toISOString(),
      history: JSON.stringify([
        { version: 1, created_at: new Date().toISOString(), label: "Uploaded bundle" },
      ]),
    });

    // Best-effort cleanup of the staging key. Failure to delete shouldn't
    // fail the request — the bundle has already landed in the skill folder.
    try {
      await deleteS3Object(fullStagingKey, config);
    } catch (err: any) {
      console.warn(`[SKILLS] Failed to delete staging key ${fullStagingKey}; continuing.`, err);
    }

    res.json({ version: 1, filesCount: result.filesCount });
  });

  /**
   * GET /skills/:skillId/files?version=N
   * Lists all files in a skill version and returns a virtual folder tree.
   */
  app.get("/skills/:skillId/files", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const { skillId } = req.params;
    const { db } = await postgresClient();
    const skill = await db("skills").where({ id: skillId }).first();
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }
    if (!(await ensureSkillRead(db, skill, authResult.user, res))) return;

    const version = req.query.version ? Number(req.query.version) : (skill.current_version ?? 1);
    const prefix = `skills/${skillId}/v${version}/`;

    const files = await listS3ObjectsByPrefix(prefix, config);
    const tree = buildFileTree(files, config.fileUploads?.s3prefix ? `${config.fileUploads.s3prefix.replace(/\/$/, "")}/` + prefix : prefix);

    res.json({ version, tree, fileCount: files.length });
  });

  /**
   * GET /skills/:skillId/download?version=N
   * Bundles every file in a skill version into a .zip for download, so users
   * can take a skill into other tools. Mirrors the flat-key → folder
   * reconstruction used by the sandbox loader (ee/invoke-skills/create-sandbox.ts
   * → downloadSkill): each S3 object's path relative to `skills/<id>/v<version>/`
   * becomes its in-archive path, preserving the original folder structure. A
   * version.txt records which version was exported.
   */
  app.get("/skills/:skillId/download", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const { skillId } = req.params;
    const { db } = await postgresClient();
    const skill = await db("skills").where({ id: skillId }).first();
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }
    if (!(await ensureSkillRead(db, skill, authResult.user, res))) return;

    const version = req.query.version
      ? Number(req.query.version)
      : (skill.current_version ?? 1);
    if (!Number.isFinite(version) || version < 1) {
      res.status(400).json({ detail: "Invalid version." });
      return;
    }

    const versionPrefix = `skills/${skillId}/v${version}/`;
    const files = await listS3ObjectsByPrefix(versionPrefix, config);

    const asSkill = req.query.format === "skill";
    const safeName =
      String(skill.name ?? "skill")
        .replace(/[^a-zA-Z0-9-_]+/g, "-")
        .replace(/^-+|-+$/g, "") || "skill";

    const zip = new JSZip();
    let fileCount = 0;
    for (const file of files) {
      // Recover the path relative to the version prefix, accounting for any
      // S3 general prefix prepended to the listed key (same slice as
      // downloadSkill). Listed keys are full keys; getS3ObjectBytes uses them
      // as-is, so no re-prefixing here.
      const prefixIndex = file.key.indexOf(versionPrefix);
      const relativePath =
        prefixIndex >= 0
          ? file.key.slice(prefixIndex + versionPrefix.length)
          : file.key;
      if (!relativePath) continue; // skip directory markers

      // Binary-safe — skill bundles can ship images, fonts, and other assets.
      const bytes = await getS3ObjectBytes(file.key, config);
      const archivePath = asSkill ? `${safeName}/${relativePath}` : relativePath;
      zip.file(archivePath, bytes);
      fileCount += 1;
    }

    const exportedAt = new Date().toISOString();
    zip.file(
      asSkill ? `${safeName}/version.txt` : "version.txt",
      [
        `Skill: ${skill.name ?? skillId}`,
        `Skill id: ${skillId}`,
        `Version: v${version}`,
        `Files: ${fileCount}`,
        `Exported at: ${exportedAt}`,
        "",
      ].join("\n"),
    );

    const buffer = await zip.generateAsync({ type: "nodebuffer" });
    const filename = asSkill ? `${safeName}.skill` : `${safeName}-v${version}.zip`;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(buffer);
  });

  /**
   * POST /skills/:skillId/sign
   * Returns a presigned PUT URL for uploading a file at an exact path within
   * the current version of the skill.
   * Body: { filePath: "scripts/analyze.py", contentType: "text/x-python" }
   */
  app.post("/skills/:skillId/sign", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const { skillId } = req.params;
    const { filePath, contentType = "application/octet-stream" } = req.body;

    if (!filePath || typeof filePath !== "string") {
      res.status(400).json({ detail: "Missing filePath in request body." });
      return;
    }

    const { db } = await postgresClient();
    const skill = await db("skills").where({ id: skillId }).first();
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }

    if (!(await ensureSkillWrite(db, skill, authResult.user, res))) return;

    const version = skill.current_version ?? 1;
    // Sanitize: strip leading slash and prevent path traversal
    const safePath = filePath.replace(/^\/+/, "").replace(/\.\.\//g, "");
    const s3Key = `skills/${skillId}/v${version}/${safePath}`;
    const fullKey = config.fileUploads?.s3prefix
      ? `${config.fileUploads.s3prefix.replace(/\/$/, "")}/${s3Key}`
      : s3Key;

    const url = await getS3SignedUploadUrl(fullKey, contentType, config);

    res.json({ key: s3Key, url, method: "PUT" });
  });

  /**
   * GET /skills/:skillId/file?key=<s3key>
   * Returns a presigned download URL. For small text files (≤ 200 KB) also
   * returns the raw content inline so the editor can avoid a second round trip.
   */
  app.get("/skills/:skillId/file", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const { skillId } = req.params;
    const { key } = req.query;

    if (!key || typeof key !== "string") {
      res.status(400).json({ detail: "Missing key query parameter." });
      return;
    }

    if (!key.startsWith(`skills/${skillId}/`)) {
      res.status(403).json({ detail: "Key does not belong to this skill." });
      return;
    }

    const { db } = await postgresClient();
    const skill = await db("skills").where({ id: skillId }).first();
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }
    if (!(await ensureSkillRead(db, skill, authResult.user, res))) return;

    const fullKey = config.fileUploads?.s3prefix
      ? `${config.fileUploads.s3prefix.replace(/\/$/, "")}/${key}`
      : key;

    const TEXT_EXTENSIONS = new Set([".md", ".txt", ".py", ".js", ".ts", ".json", ".yaml", ".yml", ".sh", ".env", ".toml", ".xml", ".html", ".css"]);
    const ext = key.slice(key.lastIndexOf(".")).toLowerCase();
    const isText = TEXT_EXTENSIONS.has(ext);

    const MAX_INLINE_BYTES = 200 * 1024;

    let content: string | undefined;
    if (isText) {
      try {
        const raw = await getS3ObjectContent(fullKey, config);
        if (raw.length <= MAX_INLINE_BYTES) {
          content = raw;
        }
      } catch {
        // Non-fatal: presigned URL will still be returned
      }
    }

    const bucket = config.fileUploads?.s3Bucket ?? "";
    const url = await getPresignedUrl(bucket, fullKey, config);

    res.json({ url, content, key });
  });

  /**
   * DELETE /skills/:skillId/file?key=<s3key>
   * Deletes a single file. Pass ?prefix=<prefix> to delete an entire folder.
   */
  app.delete("/skills/:skillId/file", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const { skillId } = req.params;
    const { key, prefix } = req.query;

    if (!key && !prefix) {
      res.status(400).json({ detail: "Provide either key or prefix query parameter." });
      return;
    }

    const guard = (s: string): boolean => !s.startsWith(`skills/${skillId}/`);

    if (key && typeof key === "string") {
      if (guard(key)) {
        res.status(403).json({ detail: "Key does not belong to this skill." });
        return;
      }
    }
    if (prefix && typeof prefix === "string") {
      if (guard(prefix)) {
        res.status(403).json({ detail: "Prefix does not belong to this skill." });
        return;
      }
    }

    const { db } = await postgresClient();
    const skill = await db("skills").where({ id: skillId }).first();
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }

    if (!(await ensureSkillWrite(db, skill, authResult.user, res))) return;

    const s3Prefix = config.fileUploads?.s3prefix
      ? `${config.fileUploads.s3prefix.replace(/\/$/, "")}/`
      : "";

    if (key && typeof key === "string") {
      const fullKey = s3Prefix + key;
      await deleteS3Object(fullKey, config);
      res.json({ deleted: 1 });
      return;
    }

    if (prefix && typeof prefix === "string") {
      const files = await listS3ObjectsByPrefix(prefix, config);
      await Promise.all(files.map((f) => deleteS3Object(f.key, config)));
      res.json({ deleted: files.length });
      return;
    }
  });

  /**
   * POST /skills/:skillId/version
   * Freezes the current version by copying all its files into the next version
   * folder. Going forward, the skill's current_version points to the new slot.
   * Body: { label?: string }
   */
  app.post("/skills/:skillId/version", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const { skillId } = req.params;
    const { label } = req.body;
    const { db } = await postgresClient();

    const skill = await db("skills").where({ id: skillId }).first();
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }

    if (!(await ensureSkillWrite(db, skill, authResult.user, res))) return;

    const currentVersion: number = skill.current_version ?? 1;
    const newVersion = currentVersion + 1;
    const currentPrefix = `skills/${skillId}/v${currentVersion}/`;
    const newPrefix = `skills/${skillId}/v${newVersion}/`;

    const files = await listS3ObjectsByPrefix(currentPrefix, config);
    if (files.length === 0) {
      res.status(400).json({ detail: "No files found in current version to snapshot." });
      return;
    }

    const s3GeneralPrefix = config.fileUploads?.s3prefix
      ? `${config.fileUploads.s3prefix.replace(/\/$/, "")}/`
      : "";

    for (const file of files) {
      const destKey = file.key.replace(s3GeneralPrefix + currentPrefix, s3GeneralPrefix + newPrefix);
      await copyS3Object(file.key, destKey, config);
    }

    const existingHistory = Array.isArray(skill.history) ? skill.history : [];
    const newHistory = [
      ...existingHistory,
      { version: newVersion, created_at: new Date().toISOString(), label: label ?? `v${newVersion}` },
    ];

    await db("skills").where({ id: skillId }).update({
      current_version: newVersion,
      updatedAt: new Date().toISOString(),
      history: JSON.stringify(newHistory),
    });

    res.json({ newVersion, fileCount: files.length });
  });

  /**
   * POST /skills/:skillId/rename
   * Moves a file within the current version by copying to the new path and
   * deleting the original.
   * Body: { sourceKey: "skills/<id>/v1/old.md", destPath: "new-name.md" }
   */
  app.post("/skills/:skillId/rename", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const { skillId } = req.params;
    const { sourceKey, destPath } = req.body;

    if (!sourceKey || !destPath) {
      res.status(400).json({ detail: "sourceKey and destPath are required." });
      return;
    }

    if (!sourceKey.startsWith(`skills/${skillId}/`)) {
      res.status(403).json({ detail: "sourceKey does not belong to this skill." });
      return;
    }

    const { db } = await postgresClient();
    const skill = await db("skills").where({ id: skillId }).first();
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }

    if (!(await ensureSkillWrite(db, skill, authResult.user, res))) return;

    const version = skill.current_version ?? 1;
    const safeDest = destPath.replace(/^\/+/, "").replace(/\.\.\//g, "");
    const destKey = `skills/${skillId}/v${version}/${safeDest}`;

    const s3Prefix = config.fileUploads?.s3prefix
      ? `${config.fileUploads.s3prefix.replace(/\/$/, "")}/`
      : "";

    const fullSourceKey = s3Prefix + sourceKey;
    const fullDestKey = s3Prefix + destKey;

    await copyS3Object(fullSourceKey, fullDestKey, config);
    await deleteS3Object(fullSourceKey, config);

    res.json({ newKey: destKey });
  });

  /**
   * GET /skills/:skillId/diff?fromVersion=1&toVersion=2
   * Compares two versions of a skill, returning per-file status
   * (added / removed / modified) and unified diff strings for changed text files.
   */
  app.get("/skills/:skillId/diff", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }

    const { skillId } = req.params;
    const fromVersion = Number(req.query.fromVersion);
    const toVersion = Number(req.query.toVersion);

    if (!fromVersion || !toVersion) {
      res.status(400).json({ detail: "fromVersion and toVersion query params are required." });
      return;
    }

    const { db } = await postgresClient();
    const skill = await db("skills").where({ id: skillId }).first();
    if (!skill) {
      res.status(404).json({ detail: "Skill not found." });
      return;
    }
    if (!(await ensureSkillRead(db, skill, authResult.user, res))) return;

    const s3Prefix = config.fileUploads?.s3prefix
      ? `${config.fileUploads.s3prefix.replace(/\/$/, "")}/`
      : "";

    const fromPrefix = `skills/${skillId}/v${fromVersion}/`;
    const toPrefix = `skills/${skillId}/v${toVersion}/`;

    const [fromFiles, toFiles] = await Promise.all([
      listS3ObjectsByPrefix(fromPrefix, config),
      listS3ObjectsByPrefix(toPrefix, config),
    ]);

    // Relativise keys so we can compare paths across versions
    const relativise = (files: S3FileObject[], prefix: string): Map<string, S3FileObject> => {
      const full = s3Prefix + prefix;
      return new Map(files.map((f) => [f.key.replace(full, ""), f]));
    };

    const fromMap = relativise(fromFiles, fromPrefix);
    const toMap = relativise(toFiles, toPrefix);

    const allPaths = new Set([...fromMap.keys(), ...toMap.keys()]);

    const TEXT_EXTENSIONS = new Set([".md", ".txt", ".py", ".js", ".ts", ".json", ".yaml", ".yml", ".sh", ".toml"]);
    const MAX_DIFF_BYTES = 500 * 1024;

    const fileDiffs = await Promise.all(
      [...allPaths].map(async (path) => {
        const inFrom = fromMap.has(path);
        const inTo = toMap.has(path);
        const status = !inFrom ? "added" : !inTo ? "removed" : "modified";

        if (status === "modified") {
          const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
          if (!TEXT_EXTENSIONS.has(ext)) {
            return { path, status };
          }
          try {
            const [fromContent, toContent] = await Promise.all([
              getS3ObjectContent(s3Prefix + fromPrefix + path, config),
              getS3ObjectContent(s3Prefix + toPrefix + path, config),
            ]);
            if (fromContent === toContent) {
              return { path, status: "unchanged" as const };
            }
            if (fromContent.length + toContent.length > MAX_DIFF_BYTES) {
              return { path, status };
            }
            // Build a simple unified diff
            const fromLines = fromContent.split("\n");
            const toLines = toContent.split("\n");
            const diff = buildUnifiedDiff(fromLines, toLines, `v${fromVersion}/${path}`, `v${toVersion}/${path}`);
            return { path, status, diff };
          } catch {
            return { path, status };
          }
        }

        return { path, status };
      }),
    );

    res.json({
      fromVersion,
      toVersion,
      files: fileDiffs.filter((f) => f.status !== "unchanged"),
    });
  });

  // ─── End Skills File Management ───────────────────────────────────────────────

  // ─── Session Files ────────────────────────────────────────────────────────────
  // Six routes that power the session files side panel on the chat page.
  // All files live under <s3prefix>/user_<userId>/sessions/<sessionId>/, the
  // same prefix the agent's writeFile and bash artifact mirroring use. User-
  // uploaded files become visible to the agent next turn (cold-start restore
  // or the explicit sync-to-sandbox route below).

  /**
   * Map a file extension to a content type. Inlined to avoid a mime-types
   * dependency; only covers the formats we actually surface in the side
   * panel (text/markdown/code/images/PDF + Office binaries). Anything else
   * falls through to application/octet-stream and the frontend offers a
   * download instead of a preview.
   */
  const SESSION_FILE_CONTENT_TYPES: Record<string, string> = {
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".json": "application/json",
    ".yaml": "text/yaml",
    ".yml": "text/yaml",
    ".py": "text/x-python",
    ".js": "application/javascript",
    ".ts": "application/typescript",
    ".tsx": "application/typescript",
    ".html": "text/html",
    ".css": "text/css",
    ".sh": "application/x-sh",
    ".xml": "application/xml",
    ".toml": "application/toml",
    ".csv": "text/csv",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".odt": "application/vnd.oasis.opendocument.text",
    ".ods": "application/vnd.oasis.opendocument.spreadsheet",
    ".odp": "application/vnd.oasis.opendocument.presentation",
  };

  function inferContentType(name: string): string {
    const dotIdx = name.lastIndexOf(".");
    if (dotIdx < 0) return "application/octet-stream";
    const ext = name.slice(dotIdx).toLowerCase();
    return SESSION_FILE_CONTENT_TYPES[ext] ?? "application/octet-stream";
  }

  /**
   * Build the prefix-shape strings we use for session-file lookups. The
   * "userSessionPrefix" is what we list against (without s3prefix; the helper
   * prepends it). "fullSessionPrefix" is what S3 returns inside object keys
   * and what we use for the auth-by-prefix check.
   */
  function buildSessionPrefixes(userId: number | string, sessionId: string) {
    const userSessionPrefix = `user_${userId}/sessions/${sessionId}/`;
    const generalPrefix = config.fileUploads?.s3prefix
      ? `${config.fileUploads.s3prefix.replace(/\/$/, "")}/`
      : "";
    const fullSessionPrefix = `${generalPrefix}${userSessionPrefix}`;
    return { userSessionPrefix, fullSessionPrefix };
  }

  /**
   * Auth + RBAC for the session-files routes. Loads the session (404 if
   * missing), checks read/write access via RBAC (403; includes the
   * super-admin bypass), and builds the S3 prefixes from the session
   * OWNER's id — not the caller's. Files are written under the owner's
   * prefix (upload-sign for the owner, sandbox mirroring, tool-output
   * offload), so building the prefix from the caller's id makes the list
   * come up empty for admins/shared users viewing someone else's session.
   */
  const loadSessionFilesAuth = async (
    req: Request,
    res: Response,
    sessionId: string,
    rights: "read" | "write",
  ) => {
    const authed = await loadAuthedSession(req, res, sessionId, rights);
    if (!authed) return null;
    // An external account is a guest of a published agent. It reaches these
    // routes with its own token, so the page hiding the files panel is not a
    // boundary: the session's agent has to offer files to its guests.
    if (isExternalUser(authed.user)) {
      const agentId = (authed.session as any)?.agent;
      const agentRow = agentId
        ? await authed.db
            .from("agents")
            .where({ id: agentId })
            .select("guest_access", "guest_auth_mode", "sandbox_enabled", "active")
            .first()
        : null;
      if (!agentAllowsGuestFiles(agentRow)) {
        res.status(403).json({ detail: "Files are not available for this conversation." });
        return null;
      }
    }
    // Legacy sessions may lack a user column value; fall back to the caller
    // (which is what every write path used before the owner-prefix fix).
    const ownerId = authed.session.user ?? authed.user.id;
    return { ...authed, ownerId, ...buildSessionPrefixes(ownerId, sessionId) };
  };

  /**
   * GET /sessions/:sessionId/files
   * Lists all files under the session owner's prefix. Access is RBAC-checked
   * against the session (read), so admins and shared users see the same
   * files the owner does. Returns presigned download URLs inline so the
   * frontend can render previews (image, PDF) without a second round trip
   * per file.
   */
  /**
   * POST /sessions/:sessionId/skills/reload
   * Re-installs the session agent's enabled skills into the live sandbox —
   * the "reload skills" action of the skill card after a skill was created
   * or updated in this conversation. The next turn would pick a changed
   * version up anyway; this makes it immediate and explicit.
   */
  app.post("/sessions/:sessionId/skills/reload", async (req: Request, res: Response) => {
    const sessionId = req.params.sessionId;
    if (!sessionId) {
      res.status(400).json({ detail: "Missing sessionId in path." });
      return;
    }
    if (!config.fileUploads) {
      res.status(500).json({ detail: "File uploads are not configured." });
      return;
    }
    const authed = await loadSessionFilesAuth(req, res, sessionId, "read");
    if (!authed) return;
    const agentId = (authed.session as any)?.agent;
    const agent = agentId ? await exuluApp.get().agent(agentId) : null;
    if (!agent) {
      res.status(404).json({ detail: "The session's agent was not found." });
      return;
    }
    try {
      const skills = await getEnabledSkills(agent, []);
      const outcome = await refreshSessionSkills(sessionId, skills, config);
      res.json({ ...outcome, skills: skills.map((s) => ({ id: s.id, name: s.name, version: s.current_version })) });
    } catch (err) {
      console.error("[SKILLS] reload failed", err);
      res.status(500).json({ detail: "Could not reload the skills." });
    }
  });

  app.get("/sessions/:sessionId/files", async (req: Request, res: Response) => {
    const sessionId = req.params.sessionId;
    if (!sessionId) {
      res.status(400).json({ detail: "Missing sessionId in path." });
      return;
    }
    if (!config.fileUploads) {
      res.status(500).json({ detail: "File uploads are not configured." });
      return;
    }

    const authed = await loadSessionFilesAuth(req, res, sessionId, "read");
    if (!authed) return;
    const { userSessionPrefix } = authed;

    let objects: S3FileObject[];
    try {
      objects = await listS3ObjectsByPrefix(userSessionPrefix, config);
    } catch (err: any) {
      console.error("[SESSION-FILES] Failed to list S3 objects", err);
      res.status(500).json({ detail: "Failed to list session files." });
      return;
    }

    const bucket = config.fileUploads.s3Bucket;
    const files = await listFilesWithOrigin({
      objects,
      presign: (key) => getPresignedUrl(bucket, key, config),
      resolveOrigin: getOriginResolver(config),
      inferContentType,
    });

    res.json({ files });
  });

  /**
   * POST /sessions/:sessionId/files/upload-sign
   * Returns a presigned PUT URL for uploading a single file into the
   * session prefix. Frontend uploads via Uppy, then calls
   * /sync-to-sandbox below to push it into the live sandbox dir.
   *
   * Body: { filename: string, contentType: string }
   * Response: { uploadUrl: string, key: string }
   */
  app.post(
    "/sessions/:sessionId/files/upload-sign",
    async (req: Request, res: Response) => {
      const sessionId = req.params.sessionId;
      if (!sessionId) {
        res.status(400).json({ detail: "Missing sessionId in path." });
        return;
      }
      if (!config.fileUploads) {
        res.status(500).json({ detail: "File uploads are not configured." });
        return;
      }
      const authed = await loadSessionFilesAuth(req, res, sessionId, "write");
      if (!authed) return;

      const { filename, contentType } = req.body ?? {};
      if (!filename || typeof filename !== "string") {
        res.status(400).json({ detail: "Missing filename in request body." });
        return;
      }
      const safeName = sanitizeFilename(filename);
      if (!safeName) {
        res
          .status(400)
          .json({ detail: "Invalid filename (no path separators, no '..')." });
        return;
      }
      if (!contentType || typeof contentType !== "string") {
        res.status(400).json({ detail: "Missing contentType in request body." });
        return;
      }

      // Guests get a bounded folder: the presigned PUT below cannot carry a
      // size limit, so the count and the total are checked before signing and
      // the size of each object once it has arrived (sync-to-sandbox).
      if (isExternalUser(authed.user)) {
        const refusal = guestUploadRefusal(
          await listS3ObjectsByPrefix(authed.userSessionPrefix, config),
        );
        if (refusal) {
          res.status(413).json({ detail: refusal });
          return;
        }
      }

      const fullKey = `${authed.fullSessionPrefix}${safeName}`;
      const uploadUrl = await getS3SignedUploadUrl(fullKey, contentType, config);

      // The frontend round-trips `key` back to the sync-to-sandbox and delete
      // routes; we return the full prefixed key so those routes can do the
      // prefix-check + S3 ops without any client-side reconstruction.
      res.json({ uploadUrl, key: fullKey });
    },
  );

  /**
   * POST /sessions/:sessionId/files/sync-to-sandbox
   * After Uppy reports a successful upload, the frontend calls this so the
   * agent's next readFile/bash sees the file. No-op if the sandbox isn't
   * currently materialized (cold-start restore handles that case).
   */
  app.post(
    "/sessions/:sessionId/files/sync-to-sandbox",
    async (req: Request, res: Response) => {
      const sessionId = req.params.sessionId;
      if (!sessionId) {
        res.status(400).json({ detail: "Missing sessionId in path." });
        return;
      }
      const { key } = req.body ?? {};
      if (!key || typeof key !== "string") {
        res.status(400).json({ detail: "Missing key in request body." });
        return;
      }

      const authed = await loadSessionFilesAuth(req, res, sessionId, "write");
      if (!authed) return;
      if (!key.startsWith(authed.fullSessionPrefix)) {
        res.status(403).json({ detail: "Key does not belong to this session." });
        return;
      }

      // A guest's oversized upload is removed rather than handed to the agent.
      if (isExternalUser(authed.user)) {
        const uploaded = (await listS3ObjectsByPrefix(authed.userSessionPrefix, config)).find(
          (object) => object.key === key,
        );
        if (guestFileTooLarge(uploaded?.size)) {
          await deleteS3Object(key, config);
          res.status(413).json({ detail: "This file is too large." });
          return;
        }
      }

      try {
        const result = await downloadKeyIntoSandbox({
          sessionId,
          userId: authed.ownerId,
          fullS3Key: key,
          config,
        });
        res.json(result);
      } catch (err: any) {
        console.error("[SESSION-FILES] sync-to-sandbox failed", err);
        res.status(500).json({ detail: "Failed to sync file into sandbox." });
      }
    },
  );

  /**
   * DELETE /sessions/:sessionId/files
   * Deletes a session file. The key arrives in the query string (URL paths
   * can't contain raw forward slashes from the S3 key safely). Prefix-check
   * enforces session ownership.
   */
  app.delete(
    "/sessions/:sessionId/files",
    async (req: Request, res: Response) => {
      const sessionId = req.params.sessionId;
      if (!sessionId) {
        res.status(400).json({ detail: "Missing sessionId in path." });
        return;
      }

      const key = req.query.key;
      if (!key || typeof key !== "string") {
        res
          .status(400)
          .json({ detail: "Missing or invalid 'key' query parameter." });
        return;
      }

      const authed = await loadSessionFilesAuth(req, res, sessionId, "write");
      if (!authed) return;
      if (!key.startsWith(authed.fullSessionPrefix)) {
        res.status(403).json({ detail: "Key does not belong to this session." });
        return;
      }

      try {
        await deleteS3Object(key, config);
        res.json({ deleted: true });
      } catch (err: any) {
        console.error("[SESSION-FILES] delete failed", err);
        res.status(500).json({ detail: "Failed to delete session file." });
      }
    },
  );

  /**
   * GET /sessions/:sessionId/file/preview-pdf
   * Renders an Office-binary (.docx/.xlsx/.pptx/etc.) to PDF via LibreOffice
   * and streams the PDF back. Cached on disk by source ETag — repeat
   * previews are instant, content updates auto-invalidate.
   */
  app.get(
    "/sessions/:sessionId/file/preview-pdf",
    async (req: Request, res: Response) => {
      // <iframe src=...> can't set Authorization: Bearer. Accept the token
      // via ?auth= query param as a fallback so the iframe can fetch the
      // PDF directly. Token still ends up in server logs / browser history —
      // acceptable for a preview that's also RBAC-checked against the
      // session plus the prefix rule below.
      if (!req.headers.authorization && typeof req.query.auth === "string") {
        req.headers.authorization = `Bearer ${req.query.auth}`;
      }
      const sessionId = req.params.sessionId;
      if (!sessionId) {
        res.status(400).json({ detail: "Missing sessionId in path." });
        return;
      }

      const key = req.query.key;
      if (!key || typeof key !== "string") {
        res
          .status(400)
          .json({ detail: "Missing or invalid 'key' query parameter." });
        return;
      }

      const authed = await loadSessionFilesAuth(req, res, sessionId, "read");
      if (!authed) return;
      if (!key.startsWith(authed.fullSessionPrefix)) {
        res.status(403).json({ detail: "Key does not belong to this session." });
        return;
      }

      const etag = await getS3ObjectEtag(key, config);
      if (!etag) {
        res.status(404).json({ detail: "Source file not found in S3." });
        return;
      }

      try {
        const pdfBytes = await getPdfPreviewBytes({
          sourceKey: key,
          etag,
          config,
        });
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Cache-Control", "private, max-age=300");
        res.send(pdfBytes);
      } catch (err: any) {
        if (err instanceof PreviewRenderError) {
          console.error("[SESSION-FILES] preview render failed", err);
          res.status(500).json({ detail: err.message });
          return;
        }
        console.error("[SESSION-FILES] preview unexpected error", err);
        res.status(500).json({ detail: "Failed to render preview." });
      }
    },
  );

  /**
   * POST /sessions/:sessionId/files/adopt
   * Copies the caller's own already-uploaded objects into this session's
   * file prefix. Feeds the artifact-panel attach flow: an artifact iframe
   * uploads bytes with the user's own token (not the session's) and hands
   * the chat panel the resulting S3 keys; this is how those bytes become a
   * session file the agent's sandbox tools can see on later turns, the same
   * way an Uppy upload would.
   *
   * `planAdoptKeys` is the actual security boundary (see that module) --
   * this route trusts its verdict and nothing else. All-or-nothing: if it
   * rejects any key for any reason (including an oversized batch or a
   * filename collision within it), nothing is copied and the response is
   * 403 with the `rejected` list for diagnostics. A partial copy would leave
   * the user looking at a files panel missing a document they watched
   * themselves attach, with nothing on screen to say why. `planAdoptSizeCheck`
   * applies the identical all-or-nothing rule to the live size-check pass
   * below, which `planAdoptKeys` can't do itself (it never touches S3).
   *
   * Body: { keys: string[] }
   * Response: { adopted: Array<{ key: string; name: string }>; rejected: Array<{ key: string; reason: string }> }
   */
  app.post(
    "/sessions/:sessionId/files/adopt",
    async (req: Request, res: Response) => {
      const sessionId = req.params.sessionId;
      if (!sessionId) {
        res.status(400).json({ detail: "Missing sessionId in path." });
        return;
      }
      if (!config.fileUploads) {
        res.status(500).json({ detail: "File uploads are not configured." });
        return;
      }

      // A dropped or malformed body (not an array) is a caller bug, not "no
      // keys" -- on this endpoint specifically, failures are security-
      // relevant to diagnose, so it gets its own 400 rather than being
      // indistinguishable from an empty adopt.
      if (!Array.isArray(req.body?.keys)) {
        res.status(400).json({ detail: "keys must be an array of strings." });
        return;
      }

      const authed = await loadSessionFilesAuth(req, res, sessionId, "write");
      if (!authed) return;

      const bucket = config.fileUploads.s3Bucket;
      const plan = planAdoptKeys(
        req.body.keys,
        authed.user,
        config.fileUploads.s3prefix,
        bucket,
      );
      if (plan.rejected.length > 0) {
        res.status(403).json({ adopted: [], rejected: plan.rejected });
        return;
      }

      const sizeChecks: Array<{ entry: (typeof plan.accepted)[number]; size: number | null }> = [];
      for (const entry of plan.accepted) {
        sizeChecks.push({ entry, size: await getS3ObjectSize(entry.source, config) });
      }
      const sizeDecision = planAdoptSizeCheck(sizeChecks, MAX_ADOPT_UPLOAD_BYTES);
      if (!sizeDecision.proceed) {
        res.status(403).json({ adopted: [], rejected: sizeDecision.rejected });
        return;
      }

      const adopted: Array<{ key: string; name: string }> = [];
      try {
        for (const entry of plan.accepted) {
          const destKey = `${authed.fullSessionPrefix}${entry.filename}`;
          await copyS3Object(entry.source, destKey, config);
          adopted.push({ key: destKey, name: entry.filename });
        }
      } catch (err: any) {
        console.error("[SESSION-FILES] adopt copy failed", err);
        res.status(500).json({ detail: "Failed to copy file into session." });
        return;
      }

      // Same sync-to-sandbox work the upload route does, so the agent sees
      // these files on its next turn without waiting for a cold-start
      // restore. Sequential, not Promise.all: downloadKeyIntoSandbox reads
      // each whole object into memory before writing it, and the batch is
      // already capped but still large enough (MAX_ADOPT_KEYS files at
      // MAX_ADOPT_UPLOAD_BYTES each) that running them concurrently would
      // hold every buffer in memory at once. Best-effort either way.
      for (const f of adopted) {
        try {
          await downloadKeyIntoSandbox({
            sessionId,
            userId: authed.ownerId,
            fullS3Key: f.key,
            config,
          });
        } catch (err) {
          console.error("[SESSION-FILES] adopt sync-to-sandbox failed", err);
        }
      }

      res.json({ adopted, rejected: [] });
    },
  );

  // ─── Project Files ───────────────────────────────────────────────────────────
  if (config.fileUploads) {
    const fileConfig = config;
    registerProjectFileRoutes(app, {
      s3prefix: config.fileUploads.s3prefix,
      loadAuthedProject,
      canWrite: async (user, project) =>
        hasProjectAccess({ project, rbac: await projectRbac(project), user, want: "write" }),
      loadAuthedSession,
      buildSessionPrefixes,
      s3: {
        ...createPromoteS3(fileConfig),
        list: (prefix) => listS3ObjectsByPrefix(prefix, fileConfig),
        presign: (key) => getPresignedUrl(fileConfig.fileUploads!.s3Bucket, key, fileConfig),
        signUpload: (key, contentType, expiresIn) => getS3SignedUploadUrl(key, contentType, fileConfig, { expiresIn }),
        remove: (key) => deleteS3Object(key, fileConfig),
        etag: (key) => getS3ObjectEtag(key, fileConfig),
      },
      resolveOrigin: getOriginResolver(fileConfig),
      inferContentType,
      previewPdf: (key, etag) => getPdfPreviewBytes({ sourceKey: key, etag, config: fileConfig }),
      isPreviewError: (err) => err instanceof PreviewRenderError,
    });
  } else {
    registerProjectFileRoutesUnconfigured(app);
  }

  // ─── End Session Files ────────────────────────────────────────────────────────

  // ─── GDPR (DSGVO Art. 15 / Art. 17) ───────────────────────────────────────────
  // Operator-driven routes for data-subject access (export) and erasure. Both
  // require super_admin; self-delete is blocked so there's always another human
  // accountable for the operation.

  /**
   * Authenticate, require super_admin, validate :id, and load the target user.
   * Returns the user row, or null after having written the appropriate error
   * response. `allowSelf=false` additionally blocks operating on the caller's
   * own account (used for DELETE).
   */
  async function resolveTargetUser(
    req: Request,
    res: Response,
    opts: { allowSelf: boolean },
  ): Promise<{ targetUser: any; db: Knex } | null> {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return null;
    }
    if (!authResult.user.super_admin) {
      res.status(403).json({ detail: "Super admin access required." });
      return null;
    }

    const targetId = Number.parseInt(req.params.id ?? "", 10);
    if (!Number.isFinite(targetId)) {
      res.status(400).json({ detail: "Invalid user id." });
      return null;
    }

    if (!opts.allowSelf && targetId === authResult.user.id) {
      res
        .status(403)
        .json({ detail: "Super admins cannot delete their own account." });
      return null;
    }

    const { db } = await postgresClient();
    const targetUser = await db.from("users").where({ id: targetId }).first();
    if (!targetUser) {
      res.status(404).json({ detail: "User not found." });
      return null;
    }

    return { targetUser, db };
  }

  // Admin: invalidates every personal token issued to another person before now.
  app.post("/users/:id/tokens/invalidate", async (req: Request, res: Response) => {
    const authResult = await requestValidators.authenticate(req);
    if (!authResult.user?.id) {
      res.status(authResult.code ?? 401).json({ detail: authResult.message });
      return;
    }
    try {
      const { db } = await postgresClient();
      const result = await invalidateUserTokens(db, authResult.user, String(req.params.id ?? ""));
      res.status(result.status).json(result.body);
    } catch (error) {
      console.error("[EXULU] Could not invalidate tokens:", error);
      res.status(500).json({ detail: "Could not invalidate tokens." });
    }
  });

  /**
   * GET /users/:id/data-export
   * Returns a ZIP containing the user's account row and all personal data we
   * hold for them in Postgres. Sensitive auth material (passwords, API key
   * hashes, tokens) is stripped from user_data.json before serialising.
   */
  app.get("/users/:id/data-export", async (req: Request, res: Response) => {
    const resolved = await resolveTargetUser(req, res, { allowSelf: true });
    if (!resolved) return;
    const { targetUser, db } = resolved;

    try {
      const role = targetUser.role
        ? await db.from("roles").where({ id: targetUser.role }).first()
        : null;
      const userExport = { ...targetUser, role: role ?? targetUser.role };
      delete userExport.password;
      delete userExport.apikey;
      delete userExport.temporary_token;
      delete userExport.anthropic_token;

      const sessions = await db
        .from("agent_sessions")
        .where({ user: targetUser.id });
      const sessionIds = sessions.map((s: any) => s.id);
      const messages = sessionIds.length
        ? await db
          .from("agent_messages")
          .whereIn("session", sessionIds)
          .orderBy("createdAt", "asc")
        : [];
      const messagesBySession = new Map<string, any[]>();
      for (const m of messages) {
        const list = messagesBySession.get(m.session) ?? [];
        // The stored turn context (memory recall, file listing) is model input, not the
        // user's conversation; it stays on the server (internal-message-metadata.ts).
        list.push(typeof m.content === "string" ? { ...m, content: stripInternalMessageMetadata(m.content) } : m);
        messagesBySession.set(m.session, list);
      }
      const sessionsWithMessages = sessions.map((s: any) => ({
        ...s,
        messages: messagesBySession.get(s.id) ?? [],
      }));

      const [feedback, promptFavorites, tracking, claimChecks, channelLinks] = await Promise.all([
        db.from("feedback").where({ user: targetUser.id }).catch(() => []),
        db
          .from("prompt_favorites")
          .where({ user_id: targetUser.id })
          .catch(() => []),
        db.from("tracking").where({ user: targetUser.id }).catch(() => []),
        // The stored claim checks keyed to this user. `payload` is personal
        // data (their answers' sentences, verbatim source quotes), so Art. 15
        // covers it. Same `.catch(() => [])` as its siblings: the table only
        // exists on deployments licensed for claim-check.
        db.from("claim_checks").where({ user: targetUser.id }).catch(() => []),
        // WhatsApp links (full identity: it is the user's own data). Empty and
        // query-free without the channels licence; never rejects.
        channelLinksForExport(db, targetUser.id),
      ]);

      const exportedAt = new Date().toISOString();
      const readme = [
        `Exulu user data export`,
        ``,
        `User id: ${targetUser.id}`,
        `Exported at: ${exportedAt}`,
        ``,
        `This archive contains the personal data Exulu holds for the user`,
        `referenced above, provided in fulfilment of DSGVO Art. 15`,
        `(Recht auf Auskunft / GDPR right of access).`,
        ``,
        `Files:`,
        `  - user_data.json        account row (password/api-key hashes stripped)`,
        `  - sessions.json         chat sessions with messages inlined`,
        `  - feedback.json         feedback the user submitted`,
        `  - prompt_favorites.json prompt-library favourites`,
        `  - tracking.json         tracking events linked to the user`,
        `  - claim_checks.json     answer verification results stored for the user`,
        `  - channel_links.json    messaging-channel (WhatsApp) links of the user`,
        ``,
      ].join("\n");

      const zip = new JSZip();
      zip.file("README.txt", readme);
      zip.file("user_data.json", JSON.stringify(userExport, null, 2));
      zip.file("sessions.json", JSON.stringify(sessionsWithMessages, null, 2));
      zip.file("feedback.json", JSON.stringify(feedback, null, 2));
      zip.file(
        "prompt_favorites.json",
        JSON.stringify(promptFavorites, null, 2),
      );
      zip.file("tracking.json", JSON.stringify(tracking, null, 2));
      zip.file("claim_checks.json", JSON.stringify(claimChecks, null, 2));
      zip.file("channel_links.json", JSON.stringify(channelLinks, null, 2));

      const buffer = await zip.generateAsync({ type: "nodebuffer" });
      const filename = `user-${targetUser.id}-export-${exportedAt.replace(/[:.]/g, "-")}.zip`;
      res.setHeader("Content-Type", "application/zip");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${filename}"`,
      );
      res.send(buffer);
    } catch (err: any) {
      console.error("[GDPR] Failed to build data export", err);
      res.status(500).json({ detail: "Failed to build data export." });
    }
  });

  /**
   * DELETE /users/:id
   * Hard-deletes the user and every row referencing them in one transaction.
   * After the DB transaction commits, S3 objects under user_<id>/ are deleted
   * best-effort — failure there is logged but does not fail the request,
   * because the personal-data set is already gone from the database.
   */
  app.delete("/users/:id", async (req: Request, res: Response) => {
    const resolved = await resolveTargetUser(req, res, { allowSelf: false });
    if (!resolved) return;
    const { targetUser, db } = resolved;

    try {
      await db.transaction(async (trx) => {
        await trx("agent_messages").where({ user: targetUser.id }).delete();
        await trx("agent_sessions").where({ user: targetUser.id }).delete();
        await trx("feedback").where({ user: targetUser.id }).delete();
        // Stored claim checks: `payload` holds the user's answers and verbatim
        // source quotes, keyed by `user`, so the docblock's "every row
        // referencing them" covers it. Guarded by hasTable because the table
        // only exists on deployments licensed for claim-check — an unguarded
        // delete would abort this transaction (and so the user deletion)
        // everywhere else.
        if (await trx.schema.hasTable("claim_checks")) {
          await trx("claim_checks").where({ user: targetUser.id }).delete();
        }
        await trx("prompt_favorites")
          .where({ user_id: targetUser.id })
          .delete();
        await trx("tracking").where({ user: targetUser.id }).delete();
        await trx("rbac").where({ user_id: targetUser.id }).delete();
        // Messaging-channel links: no-op without the channels licence.
        await afterUserDelete(trx, targetUser.id);
        await trx("users").where({ id: targetUser.id }).delete();
      });
    } catch (err: any) {
      console.error("[GDPR] Failed to delete user", err);
      res.status(500).json({ detail: "Failed to delete user." });
      return;
    }

    try {
      const prefix = `user_${targetUser.id}/`;
      const files = await listS3ObjectsByPrefix(prefix, config);
      await Promise.all(files.map((f) => deleteS3Object(f.key, config)));
    } catch (err: any) {
      console.error("[GDPR] DB delete succeeded but S3 cleanup failed", err);
    }

    res.status(204).send();
  });

  // ─── End GDPR ─────────────────────────────────────────────────────────────────

  // ── Shareable artifacts ──────────────────────────────────────────────
  // List all shares for a given s3key (created by the caller).
  app.get("/shared-artifacts", async (req: Request, res: Response) => {
    const { db } = await postgresClient();
    const auth = await requestValidators.authenticate(req);
    if (!auth.user?.id) {
      res.status(401).json({ detail: "Authentication required." });
      return;
    }
    const s3keyRaw = req.query.s3key;
    if (!s3keyRaw || typeof s3keyRaw !== "string") {
      res.status(400).json({ detail: "s3key query parameter is required." });
      return;
    }
    const bucket = config.fileUploads?.s3Bucket ?? "";
    const normalizedKey = normalizeS3Key(s3keyRaw, bucket);
    const rows = await db("shared_artifacts")
      .where({ s3key: normalizedKey, created_by: auth.user.id })
      .orderBy("createdAt", "desc")
      .select("name", "auth_mode", "expires_at", "rights_mode");
    res.json(rows.map((r: any) => ({
      name: r.name,
      auth_mode: r.auth_mode,
      expires_at: r.expires_at ?? null,
      rights_mode: r.rights_mode ?? null,
    })));
  });

  // Delete a share (creator or super admin). Removes RBAC entries before deleting the row.
  app.delete("/shared-artifacts/:name", async (req: Request, res: Response) => {
    const { db } = await postgresClient();
    const auth = await requestValidators.authenticate(req);
    if (!auth.user?.id) {
      res.status(401).json({ detail: "Authentication required." });
      return;
    }
    const row = await getSharedArtifactByName(db, req.params.name ?? "");
    if (!row) {
      res.status(404).json({ detail: "Not found." });
      return;
    }
    if (!canManageShare(row, auth.user)) {
      res.status(403).json({ detail: "You can only delete your own share links." });
      return;
    }
    await db("rbac").where({ entity: "shared_artifact", target_resource_id: row.id }).delete();
    await db("shared_artifacts").where({ id: row.id }).delete();
    res.status(204).end();
  });

  // The editable settings of a share (creator or super admin): what the
  // sharing dialog needs, including the rbac scope. Never the password hash.
  app.get("/shared-artifacts/:name/settings", async (req: Request, res: Response) => {
    const { db } = await postgresClient();
    const auth = await requestValidators.authenticate(req);
    if (!auth.user?.id) {
      res.status(401).json({ detail: "Authentication required." });
      return;
    }
    const row = await getSharedArtifactByName(db, req.params.name ?? "");
    if (!row) {
      res.status(404).json({ detail: "Not found." });
      return;
    }
    if (!canManageShare(row, auth.user)) {
      res.status(403).json({ detail: "You can only manage your own share links." });
      return;
    }
    const rbac: any[] = await db("rbac")
      .where({ entity: "shared_artifact", target_resource_id: row.id })
      .select("*");
    const versions = readVersions(row.versions);
    const versionUsers = await loadUserNames(
      db,
      versions.map((v) => v.replaced_by).filter((id): id is number => id !== null),
    );
    res.json({
      name: row.name,
      auth_mode: row.auth_mode,
      expires_at: row.expires_at ?? null,
      rights_mode: row.rights_mode ?? null,
      content_type: row.content_type ?? null,
      s3key: row.s3key,
      created_by: row.created_by ?? null,
      // Coerced, not `?? []`: see readAgentSlots on why a stored non-array is
      // a real possibility and why a reader has to survive one.
      agent_slots: readAgentSlots(row.agent_slots),
      external_access: row.external_access === true,
      ...detailsOf(row),
      // Older files, newest first; at most MAX_OLDER_VERSIONS (artifact-library.ts).
      versions: versions.map((v) => ({
        s3key: v.s3key,
        filename: versionFilename(v),
        content_type: v.content_type,
        replaced_at: v.replaced_at,
        replaced_by: personRef(v.replaced_by, versionUsers),
      })),
      rbac: {
        users: rbac.filter((r) => r.access_type === "User").map((r) => ({ id: r.user_id, rights: r.rights })),
        roles: rbac.filter((r) => r.access_type === "Role").map((r) => ({ id: r.role_id, rights: r.rights })),
        teams: rbac.filter((r) => r.access_type === "Team").map((r) => ({ id: r.team_id, rights: r.rights })),
      },
    });
  });

  // Change a share (creator or super admin): name, auth_mode (+ password),
  // expiry, and for regular mode the rights scope. Mirrors the create
  // validation; see validateUpdateInput / planShareUpdate.
  app.patch("/shared-artifacts/:name", async (req: Request, res: Response) => {
    const { db } = await postgresClient();
    const auth = await requestValidators.authenticate(req);
    if (!auth.user?.id) {
      res.status(401).json({ detail: "Authentication required." });
      return;
    }
    const row = await getSharedArtifactByName(db, req.params.name ?? "");
    if (!row) {
      res.status(404).json({ detail: "Not found." });
      return;
    }
    if (!canManageShare(row, auth.user)) {
      res.status(403).json({ detail: "You can only change your own share links." });
      return;
    }
    const input = (req.body ?? {}) as Record<string, any>;
    const now = new Date();
    const valid = validateUpdateInput(input, row, now);
    if (!valid.ok) {
      res.status(400).json({ detail: valid.message });
      return;
    }
    if (!mayChangeExternalRelease(auth.user, input.external_access, row.external_access)) {
      res.status(403).json({ detail: EXTERNAL_SUPER_ADMIN_ONLY });
      return;
    }
    if (externalAccessCheckApplies(input, row)) {
      let teams: { name: string }[] = [];
      if (externalAccessNeedsTeams(input, row)) {
        // Teams granted after this PATCH: the body's rbac replaces the stored
        // grants (handleRBACUpdate), otherwise the stored ones stay.
        let teamIds: unknown[];
        if (input.rbac && typeof input.rbac === "object") {
          teamIds = Array.isArray(input.rbac.teams) ? input.rbac.teams.map((t: any) => t?.id) : [];
        } else {
          const stored: any[] = await db("rbac")
            .where({ entity: "shared_artifact", target_resource_id: row.id, access_type: "Team" })
            .select("team_id");
          teamIds = stored.map((r) => r.team_id);
        }
        teams = await teamNamesByIds(db, teamIds);
      }
      const externalError = validateExternalAccessUpdate(input, row, teams);
      if (externalError) {
        res.status(400).json({ detail: externalError });
        return;
      }
    }
    // Title, description, tags, collection, kind, archive (artifact-library.ts).
    const details = planDetails(input, now);
    if (!details.ok) {
      res.status(400).json({ detail: details.message });
      return;
    }
    if (input.s3key !== undefined) {
      input.s3key = normalizeS3Key(String(input.s3key), config.fileUploads?.s3Bucket ?? "");
      if (!ownsObjectKey(input.s3key, auth.user, config.fileUploads?.s3prefix)) {
        res.status(403).json({ detail: "You can only point a share at a file you uploaded yourself." });
        return;
      }
    }
    const newHash = input.password ? await hashSharePassword(String(input.password)) : null;
    const patch = planShareUpdate(input, row, newHash, now);
    // `agent_slots` is a `jsonb` column, and knex's `prepBindings` is the
    // identity function for pg — so a raw JS array reaches node-postgres'
    // `prepareValue`, which serialises it as a POSTGRES ARRAY LITERAL, not as
    // JSON: `[{key,agentId}]` becomes `{"{\"key\":…}"}`, which is not valid
    // JSON and so 500s the write, and `[]` becomes `{}`, which IS valid JSON
    // but an object — silently corrupting the column for every reader (see
    // readAgentSlots). Stringified here, at the db boundary, exactly as every
    // other json-array write on this file does (image_keys, revised_prompts,
    // tags, history) and as the generic mutation layer does for json-typed
    // fields (graphql/mutations/index.ts). Deliberately NOT inside
    // planShareUpdate: that stays a pure domain-patch builder, with no
    // knowledge of how a column is encoded.
    if (patch.agent_slots !== undefined) patch.agent_slots = JSON.stringify(patch.agent_slots);
    Object.assign(patch, details.patch);
    if (patch.tags !== undefined) patch.tags = JSON.stringify(patch.tags);
    // Replacing the file keeps the one it replaces as a version. Decided here
    // and not in the client: every way of re-pointing a share goes through
    // this route, so no caller can forget it.
    if (typeof patch.s3key === "string") {
      const versions = versionsAfterReplace(row, patch.s3key, userIdOf(auth.user.id), now);
      if (versions) patch.versions = JSON.stringify(versions);
    }
    patch.updated_by = userIdOf(auth.user.id);
    if (typeof patch.name === "string" && patch.name !== row.name) {
      const taken = await getSharedArtifactByName(db, patch.name);
      if (taken) {
        res.status(409).json({ detail: "That share name is already taken." });
        return;
      }
    }
    const [updated] = await db("shared_artifacts").where({ id: row.id }).update(patch).returning("*");
    if (patch.auth_mode === "regular") {
      if (input.rbac && typeof input.rbac === "object") {
        const existing: any[] = await db("rbac")
          .where({ entity: "shared_artifact", target_resource_id: row.id })
          .select("*");
        await handleRBACUpdate(db, "shared_artifact", row.id, input.rbac, existing);
      }
    } else {
      // public/password shares ignore rbac; drop stale scope rows.
      await db("rbac").where({ entity: "shared_artifact", target_resource_id: row.id }).delete();
    }
    res.json({
      name: updated.name,
      auth_mode: updated.auth_mode,
      expires_at: updated.expires_at ?? null,
      rights_mode: updated.rights_mode ?? null,
      agent_slots: readAgentSlots(updated.agent_slots),
      external_access: updated.external_access === true,
      ...detailsOf(updated),
      version_count: readVersions(updated.versions).length,
    });
  });

  // The agent bindings for an artifact's panel, for a *viewer* rather than
  // the creator (contrast GET /settings above, which is canManageShare-only).
  // A public/password share 404s here — the same shape as a missing row —
  // so this endpoint never reveals whether the panel capability exists for
  // a share that cannot carry it; `GET /meta` is unauthenticated, so putting
  // slots there would publish agent ids to anyone with the share name.
  //
  // Authenticates before the row lookup, so an unauthenticated caller gets
  // 401 regardless of whether the name exists or what mode it is in.
  //
  // The 404-missing / 410-expired / mode-or-access-check ordering below
  // mirrors /meta and /content (and /access in viewer-identity-routes.ts):
  // expiry is checked immediately after existence and before anything
  // mode-specific, so an expired share 410s here exactly as it does on
  // every other read path for this resource — a viewer normally finds that
  // out from /meta first, which is exactly why this route must not be the
  // one place that forgets.
  //
  // Runs the same regular-mode RBAC check as GET /content and
  // /shared-artifacts/:name/access above (viewer-identity-routes.ts): this
  // duplicates that block deliberately, for the same reason those two do —
  // if this changes, check the other two as well.
  app.get("/shared-artifacts/:name/panel", async (req: Request, res: Response) => {
    const { db } = await postgresClient();
    const auth = await requestValidators.authenticate(req);
    if (!auth.user?.id) {
      res.status(401).json({ detail: "Authentication required." });
      return;
    }
    const row = await getSharedArtifactByName(db, req.params.name ?? "");
    if (!row) {
      res.status(404).json({ detail: "Not found." });
      return;
    }
    if (isExpired(row.expires_at, new Date())) {
      res.status(410).json({ detail: "This link has expired." });
      return;
    }
    if (row.auth_mode !== "regular") {
      res.status(404).json({ detail: "Not found." });
      return;
    }
    const rbac = await RBACResolver(
      db,
      "shared_artifact",
      row.id,
      row.rights_mode || "private",
    );
    const ok = await checkRecordAccess({ ...row, RBAC: rbac }, "read", auth.user);
    if (!ok) {
      res.status(403).json({ detail: "You don't have access to this artifact." });
      return;
    }
    res.json({
      agent_slots: readAgentSlots(row.agent_slots),
      can_manage: !row.archived_at && canManageShare(row, auth.user),
      title: row.title ?? null,
      description: row.description ?? null,
    });
  });

  // POST /shared-artifacts lives in shared-artifact-create-route.ts so its
  // contract (a share may only point at the caller's own upload) is testable
  // with supertest and no Postgres. See shared-artifact-create-route.test.ts.
  registerCreateShareRoute(app, {
    authenticate: (req) => requestValidators.authenticate(req),
    getDb: async () => (await postgresClient()).db,
    bucket: config.fileUploads?.s3Bucket ?? "",
    s3prefix: config.fileUploads?.s3prefix,
    handleRBACUpdate,
  });

  // The list for the Artifacts screen and the version history. Contract and
  // reasoning in artifact-library-routes.ts; tested in its .test.ts.
  registerArtifactLibraryRoutes(app, {
    authenticate: (req) => requestValidators.authenticate(req),
    getDb: async () => (await postgresClient()).db,
    visibleTo: (query, user) => applyAccessControl(sharedArtifactsSchema(), query, user),
    agentsVisibleTo: (query, user) => applyAccessControl(agentsSchema(), query, user),
    getBytes: (s3key) => getS3ObjectBytes(s3key, config),
  });

  // Resolve the gate. internal-key only; never returns the hash or bytes.
  // Resolve the gate. Public (the share name is the capability) — returns only
  // low-sensitivity metadata (auth_mode/filename/expiry), never the password
  // hash or bytes. Lets the frontend decide which gate to render.
  app.get("/shared-artifacts/:name/meta", async (req: Request, res: Response) => {
    const { db } = await postgresClient();
    const row = await getSharedArtifactByName(db, req.params.name ?? "");
    if (!row) {
      res.status(404).json({ detail: "Not found." });
      return;
    }
    if (isExpired(row.expires_at, new Date())) {
      res.status(410).json({ detail: "This link has expired." });
      return;
    }
    res.json(publicMetaFor(row));
  });

  // GET /shared-artifacts/:name/access live in viewer-identity-routes.ts so
  // their HTTP contract is testable with supertest and no Postgres. See
  // viewer-identity-routes.test.ts.
  registerViewerIdentityRoutes(app, {
    authenticate: (req) => requestValidators.authenticate(req),
    getDb: async () => (await postgresClient()).db,
    RBACResolver,
    checkRecordAccess,
  });

  // GET /shared-artifacts/:name/external — companion-only release check; see
  // companion/external-share-route.ts.
  registerExternalShareRoute(app, {
    getDb: async () => (await postgresClient()).db,
  });

  // GET /companion/status, /companion/released — super-admin view of the
  // companion server; see companion/status-routes.ts.
  registerCompanionStatusRoutes(app, {
    authenticate: (req) => requestValidators.authenticate(req),
    getDb: async () => (await postgresClient()).db,
  });

  // POST /tools/:id — direct calls to tools that set `api: { enabled: true }`.
  // Contract and reasoning in tool-api-route.ts; tested in tool-api-route.test.ts.
  registerToolApiRoutes(app, {
    authenticate: (req) => requestValidators.authenticate(req),
    tools,
    contexts,
    config,
    buildUpload: (cfg, user) => buildToolUpload(cfg, user),
    buildArtifacts: (user, tool) => buildToolArtifactsFor(config, user, tool),
    onCall: async ({ tool, user, req, toolCallId, input, output, status, error, durationMs }) => {
      await updateStatistic({
        name: "count",
        label: tool.name,
        type: STATISTICS_TYPE_ENUM.TOOL_CALL as STATISTICS_TYPE,
        trigger: "api",
        count: 1,
        user: user.id,
        role: user.role?.id,
      });
      const auditLogger = getAuditLogger(config ?? {});
      await emitToolCallAudit(auditLogger, {
        durationMs,
        agent: undefined,
        tool: { id: tool.id, name: tool.name, category: tool.category, authentication: tool.authentication },
        user,
        projectId: undefined,
        sessionID: undefined,
        toolCallId,
        input,
        output,
        status,
        error,
        client: extractClientInfo(req),
      });
    },
  });

  // POST /claims/check lives in ee/claim-check/routes.ts so its full HTTP
  // contract (licensing, payload caps, rate limiting, model fallback) is
  // unit-testable with supertest and no Postgres. See routes.test.ts.
  registerClaimCheckRoutes(app, {
    authenticate: (req) => requestValidators.authenticate(req),
    checkApiKeyScope,
    checkRecordAccess,
    getAgent: (id) => exuluApp.get().agent(id),
    resolveModel: ({ modelId, user }) => resolveModel({ modelId, user }),
    runCheck: runClaimCheck,
    isLicensed: () => Boolean(checkLicense()["claim-check"]),
    limiter: claimCheckLimiter,
    isExternalUser,
    externalRateLimitExceeded,
    // Platform default model for callers with no agent; empty until an
    // operator sets it.
    platformDefaultModel: async () => process.env.CLAIM_CHECK_DEFAULT_MODEL ?? "",
    secondChanceFor: ({ agent, user, model, cap }) =>
      makeSecondChance({ agent, user, role: user?.role?.id, model, contexts: contexts ?? [], cap }),
    // The SQL bodies live in src/exulu/claim-check/store.ts, not inline here:
    // a 5,000+ line factory is not a testable seam, and the scoping these two
    // functions enforce (never a delete, both session AND user in the same
    // query) is the one guarantee in this feature that has to be verified
    // against a real query builder, not a jest.fn() at the handler level.
    // See store.test.ts.
    saveClaimCheck: async (args) => {
      const { db } = await postgresClient();
      await storeClaimCheck(db, args);
    },
    listClaimChecks: async (args) => {
      const { db } = await postgresClient();
      return listStoredClaimChecks(db, args);
    },
    // The POST's "is this verdict already on disk" lookup. Same module, same
    // caller-scoping as the two above.
    findClaimCheck: async (args) => {
      const { db } = await postgresClient();
      return findStoredClaimCheck(db, args);
    },
  });

  // Serve bytes. Auth depends on the row's auth_mode.
  app.get("/shared-artifacts/:name/content", async (req: Request, res: Response) => {
    const { db } = await postgresClient();
    const row = await getSharedArtifactByName(db, req.params.name ?? "");
    if (!row) {
      res.status(404).json({ detail: "Not found." });
      return;
    }
    if (isExpired(row.expires_at, new Date())) {
      res.status(410).json({ detail: "This link has expired." });
      return;
    }

    // Auth depends on the row's auth_mode. public: no check — the share name is
    // the capability. password/regular gate below.
    if (row.auth_mode === "password") {
      const pw = (req.headers["x-share-password"] as string) || "";
      if (!row.password_hash || !(await verifySharePassword(pw, row.password_hash))) {
        res.status(401).json({ detail: "Incorrect password." });
        return;
      }
    } else if (row.auth_mode === "regular") {
      // regular: viewer's bearer token; backend enforces RBAC.
      //
      // This block is deliberately duplicated by the regular-mode RBAC check
      // in viewer-identity-routes.ts's GET /shared-artifacts/:name/access
      // (extracting a shared helper would mean touching this route, which
      // was out of scope for that capability). If this block changes, check
      // that one too — the two must change together.
      const viewer = await requestValidators.authenticate(req);
      if (!viewer.user?.id) {
        res.status(401).json({ detail: "Authentication required." });
        return;
      }
      const rbac = await RBACResolver(
        db,
        "shared_artifact",
        row.id,
        row.rights_mode || "private",
      );
      const ok = await checkRecordAccess({ ...row, RBAC: rbac }, "read", viewer.user);
      if (!ok) {
        res.status(403).json({ detail: "You don't have access to this artifact." });
        return;
      }
    }

    let bytes: Buffer;
    try {
      bytes = await getS3ObjectBytes(row.s3key, config);
    } catch (e: any) {
      if (
        e?.name === "NoSuchKey" ||
        e?.name === "NotFound" ||
        e?.$metadata?.httpStatusCode === 404
      ) {
        res.status(404).json({ detail: "Artifact file not found." });
        return;
      }
      console.error("[EXULU] shared-artifact content read failed", e);
      res.status(500).json({ detail: "Failed to read artifact." });
      return;
    }

    // An open, for "last opened" and "opens in 30 days" in the Artifacts
    // screen — unless the request says it is a preview (a thumbnail in a
    // list must not make an artifact look used). After every gate and after
    // the bytes were found, so a refused or broken request counts nothing;
    // and never in the way of the response.
    if (!isPreviewRequest(req.query as Record<string, unknown>)) {
      const openedAt = new Date();
      try {
        await db("shared_artifacts")
          .where({ id: row.id })
          .update({ last_opened_at: openedAt, opens: JSON.stringify(opensAfterOpen(row.opens, openedAt)) });
      } catch (e) {
        console.error("[EXULU] could not count artifact open", row.name, e);
      }
    }

    const headers = contentHeadersFor(
      row.s3key,
      row.content_type,
      deriveFilename(row.s3key),
    );
    res.setHeader("Content-Type", headers.contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    if (headers.disposition) res.setHeader("Content-Disposition", headers.disposition);
    res.send(bytes);
  });

  // WhatsApp channel API (channel spec §5.5, §6): the agent editor's admin routes and the
  // signed-in customer's link-code / unlink routes. Handlers and their authorisation live in
  // channels/api.ts so the HTTP contract is testable with supertest and no Postgres or Redis.
  registerChannelApi(app, {
    authenticate: (req) => requestValidators.authenticate(req),
    getDb: async () => (await postgresClient()).db,
    getStore: async () => {
      const client = (await redisClient()).client;
      return client && client.isReady ? channelStoreFromRedis(client) : null;
    },
    loadAgent: (id) => exuluApp.get().agent(id),
    checkRecordAccess: (record, request, user) => checkRecordAccess(record, request, user),
    entitled: () => {
      const license = checkLicense();
      return license["channels"] === true && license["queues"] === true;
    },
  });

  // ---- Public agents (spec 2026-07-16-public-agents §3.3) ----------------
  // Unauthenticated by design: only whitelisted fields ever leave here, and
  // every handler re-checks guest_access so unpublishing is immediate.

  const resolvePublicAgentSlug = async (
    agentModel: string | null | undefined,
  ): Promise<string> => {
    // Mirrors the computed agent.slug in
    // graphql/utilities/sanitize-and-hydrate-fields.ts (~line 125).
    if (isLiteLLMEnabled()) return "/agents/litellm/run";
    if (!agentModel) return "";
    return "";
  };

  const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /**
   * getS3ObjectBytes takes a BARE key — it supplies the bucket itself from
   * config (the sibling deleteS3Object documents this as "no bucket prefix").
   * Agent file columns, however, store the bucket-prefixed form the file
   * picker produces, e.g.
   *   dx-newlift-…-app_data-…/test/global/<uuid>-_EXULU_newton-agent-idle.json
   * Passing that through unchanged asks S3 for <bucket>/<bucket>/… and gets a
   * NoSuchKey. Same normalisation the authenticated delete path uses; a no-op
   * for keys that are already bare, so it is safe on either shape.
   */
  const stripBucketPrefix = (key: string, cfg: ExuluConfig): string => {
    const bucket = cfg.fileUploads?.s3Bucket;
    return bucket ? key.replace(`${bucket}/`, "") : key;
  };

  const getGuestAgentById = async (id: string) => {
    // Reject non-UUID ids immediately — the DB uuid cast would throw a 500.
    if (!UUID_RE.test(id)) return undefined;
    const { db } = await postgresClient();
    return db
      .from("agents")
      .where({ id, guest_access: true, active: true })
      .first();
  };

  app.get("/public-agents", async (_req: Request, res: Response) => {
    const { db } = await postgresClient();
    const rows = await db
      .from("agents")
      .where({ guest_access: true, active: true })
      .select(
        "id",
        "name",
        "description",
        "image",
        "welcomemessage",
        "welcomemessage_translations",
        "model",
        "guest_auth_mode",
        "guest_cover_image",
        // Presence only — publicAgentView turns these into booleans and the
        // bytes are served by /public-agents/:id/animation/:kind.
        "animation_idle",
        "animation_responding",
        // Presence of the guest files feature, never the sandbox itself.
        "sandbox_enabled",
      );
    const views = await Promise.all(
      rows.map(async (row) =>
        publicAgentView(row, await resolvePublicAgentSlug(row.model)),
      ),
    );
    res.json(views);
  });

  app.get("/public-agents/:id/meta", async (req: Request, res: Response) => {
    const row = await getGuestAgentById(req.params.id ?? "");
    if (!row) {
      res.status(404).json({ detail: "Not found." });
      return;
    }
    res.json(publicAgentView(row, await resolvePublicAgentSlug(row.model)));
  });

  app.get("/public-agents/:id/cover", async (req: Request, res: Response) => {
    const row = await getGuestAgentById(req.params.id ?? "");
    if (!row?.guest_cover_image) {
      res.status(404).json({ detail: "Not found." });
      return;
    }
    let bytes: Buffer;
    try {
      bytes = await getS3ObjectBytes(
        stripBucketPrefix(row.guest_cover_image, config),
        config,
      );
    } catch (e: any) {
      if (
        e?.name === "NoSuchKey" ||
        e?.name === "NotFound" ||
        e?.$metadata?.httpStatusCode === 404
      ) {
        res.status(404).json({ detail: "Cover not found." });
        return;
      }
      console.error("[EXULU] public-agent cover read failed", e);
      res.status(500).json({ detail: "Failed to read cover." });
      return;
    }
    const ext = row.guest_cover_image.split(".").pop()?.toLowerCase();
    const contentType =
      ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    res.setHeader("Content-Type", contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(bytes);
  });

  // Lottie JSON for the guest chat avatar. Mirrors /cover: the projection
  // exposes only a presence flag, the bytes come from here, and the storage
  // key never leaves the server. Without this the guest chat falls back to the
  // bundled default sphere, because the internal path resolves animations
  // through an authenticated presigned-URL endpoint a guest cannot call.
  app.get(
    "/public-agents/:id/animation/:kind",
    async (req: Request, res: Response) => {
      const kind = req.params.kind;
      if (kind !== "idle" && kind !== "responding") {
        res.status(404).json({ detail: "Not found." });
        return;
      }
      const row = await getGuestAgentById(req.params.id ?? "");
      const key =
        kind === "idle" ? row?.animation_idle : row?.animation_responding;
      if (!key) {
        res.status(404).json({ detail: "Not found." });
        return;
      }
      let bytes: Buffer;
      try {
        bytes = await getS3ObjectBytes(stripBucketPrefix(key, config), config);
      } catch (e: any) {
        if (
          e?.name === "NoSuchKey" ||
          e?.name === "NotFound" ||
          e?.$metadata?.httpStatusCode === 404
        ) {
          res.status(404).json({ detail: "Animation not found." });
          return;
        }
        console.error("[EXULU] public-agent animation read failed", e);
        res.status(500).json({ detail: "Failed to read animation." });
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.send(bytes);
    },
  );

  app.post(
    "/public-agents/:id/verify-password",
    async (req: Request, res: Response) => {
      // Rate-limit before any DB lookup or bcrypt compare (spec §3.5).
      const ip = extractClientIp(req as any);
      if (guestRateLimitExceeded(ip)) {
        res.status(429).json({ detail: "Too many requests. Try again later." });
        return;
      }
      const row = await getGuestAgentById(req.params.id ?? "");
      if (!row || row.guest_auth_mode !== "password") {
        res.status(404).json({ detail: "Not found." });
        return;
      }
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      if (
        !row.guest_password_hash ||
        !(await verifySharePassword(password, row.guest_password_hash))
      ) {
        res.status(401).json({ detail: "Incorrect password." });
        return;
      }
      res.status(204).end();
    },
  );

  app.use(express.static("public"));

  return app;
};

/**
 * Produce a minimal unified diff string from two arrays of lines.
 * Uses a greedy LCS-based approach suitable for small-to-medium text files.
 */
function buildUnifiedDiff(
  fromLines: string[],
  toLines: string[],
  fromLabel: string,
  toLabel: string,
): string {
  // Simple Myers-diff-inspired implementation: compute edit script via LCS
  function lcs(a: string[], b: string[]): number[][] {
    const m = a.length;
    const n = b.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        dp[i]![j] = a[i - 1] === b[j - 1] ? (dp[i - 1]![j - 1] ?? 0) + 1 : Math.max(dp[i - 1]![j] ?? 0, dp[i]![j - 1] ?? 0);
      }
    }
    return dp;
  }

  type Hunk = { op: "=" | "-" | "+"; line: string };

  function diff(a: string[], b: string[]): Hunk[] {
    const table = lcs(a, b);
    const result: Hunk[] = [];
    let i = a.length;
    let j = b.length;
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
        result.unshift({ op: "=", line: a[i - 1]! });
        i--;
        j--;
      } else if (j > 0 && (i === 0 || (table[i]![j - 1] ?? 0) >= (table[i - 1]![j] ?? 0))) {
        result.unshift({ op: "+", line: b[j - 1]! });
        j--;
      } else {
        result.unshift({ op: "-", line: a[i - 1]! });
        i--;
      }
    }
    return result;
  }

  const CONTEXT = 3;
  const hunks = diff(fromLines, toLines);
  const lines: string[] = [`--- ${fromLabel}`, `+++ ${toLabel}`];

  // Group into context windows
  let hunkStart = -1;
  for (let idx = 0; idx < hunks.length; idx++) {
    const h = hunks[idx]!;
    if (h.op !== "=") {
      if (hunkStart < 0) {
        hunkStart = Math.max(0, idx - CONTEXT);
      }
    } else if (hunkStart >= 0 && idx - hunkStart > CONTEXT * 2) {
      // Flush hunk
      const slice = hunks.slice(hunkStart, Math.min(idx, hunkStart + (idx - hunkStart)));
      lines.push(`@@ -${hunkStart + 1} +${hunkStart + 1} @@`);
      for (const s of slice) {
        lines.push((s.op === "=" ? " " : s.op) + s.line);
      }
      hunkStart = -1;
    }
  }
  if (hunkStart >= 0) {
    const slice = hunks.slice(hunkStart, Math.min(hunks.length, hunkStart + hunks.length));
    lines.push(`@@ -${hunkStart + 1} +${hunkStart + 1} @@`);
    for (const s of slice) {
      lines.push((s.op === "=" ? " " : s.op) + s.line);
    }
  }

  return lines.join("\n");
}
