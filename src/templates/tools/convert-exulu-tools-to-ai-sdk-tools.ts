import { isManagedMemoryPool } from "@SRC/exulu/managed-contexts";
import { ExuluTool } from "@SRC/exulu/tool";
import type { ExuluContext } from "@SRC/exulu/context";
import { updateStatistic } from "@SRC/exulu/statistics";
import type { ExuluAgentToolConfig } from "@EXULU_TYPES/models/exulu-agent-tool-config";
import { buildToolArtifactsFor } from "./tool-artifacts";
import { postgresClient } from "@SRC/postgres/client";
import { treatAsGuest } from "@SRC/exulu/public-surface";
import CryptoJS from "crypto-js";
import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluConfig } from "@SRC/exulu/app";
import type { LanguageModel, Tool } from "ai";
import type { ExuluAgent } from "@EXULU_TYPES/models/agent";
import { createSessionItemsRetrievalTool } from "./session-items-retrieval-tool";
import { automaticWebSearch } from "./web-search-policy";
import { answeredApprovalToolCallIds, needsApprovalForCall } from "@SRC/exulu/approval-revalidation";
import { createAgenticRetrievalTool } from "@EE/agentic-retrieval/pipeline/index";
import {
  buildProjectKbProfileDefaults,
  type ProjectScope,
} from "@EE/agentic-retrieval/pipeline/project-scope";
import { sanitizeToolName } from "@SRC/utils/sanitize-tool-name";
import type { Item } from "@EXULU_TYPES/models/item";
import { STATISTICS_TYPE_ENUM, type STATISTICS_TYPE } from "@EXULU_TYPES/enums/statistics";
import type { Request } from "express";
import { createMemoryTools } from "@SRC/exulu/memory/tools";
import { checkMemoryBase } from "@SRC/exulu/memory/memory-base";
import { isMemoryToolId, type MemoryDecision } from "@SRC/exulu/memory/decisions";
import { collectKbWriteTools } from "./context-write-tools";
import { createTurnProject } from "@SRC/exulu/turn-project";
import { createCreateProjectTool } from "./create-project-tool";
import { createSaveToProjectTool } from "./save-to-project-tool";
import { collectSkillAuthorTools } from "./skill-author-tools";
import { artifactRenderer } from "@EE/sidekick/render-artifact";
import { collectSidekickTools } from "@EE/sidekick/agent";
import { SCREENSHOT_TOOL_NAME } from "@SRC/skills/artifact-ui";
import type { SidekickContext } from "@EE/sidekick/agent-changes";
import { parseKbEditorConfig } from "./kb-editor-config";
import {
  loadSkillActions,
  loadTurnRequestActions,
  s3SkillFileStore,
  type LoadedRequestActions,
} from "@EE/invoke-skills/skill-actions/load";
import type { SkillRequestAuditEvent } from "@EE/invoke-skills/skill-actions/request-sender";
import { buildSkillRequestEvent } from "@SRC/exulu/audit/emitters/skill-request";
import { buildConnectorCallEvent } from "@SRC/exulu/audit/emitters/connector-call";
import { CONNECTOR_TOOL_CATEGORY, createConnectorTools } from "@EE/connectors/turn-tools";
import { CONNECTOR_TOOL_TYPE } from "@EE/connectors/types";
import {
  createFreshRequestSender,
  createRunSkillActionTool,
  type ChangingActions,
  deriveConnectedContextIds,
  effectiveChangingActions,
  RUN_SKILL_ACTION_TOOL_ID,
} from "@EE/invoke-skills/skill-actions/tool";
import type { CardDecision, SkillDecision } from "@SRC/exulu/skills/decisions";
import type { VectorSearchChunkResult } from "@SRC/graphql/resolvers/vector-search";
import type { ExuluSkill } from "@EXULU_TYPES/skill";
import { createSessionSandbox } from "@EE/invoke-skills/create-sandbox";
import { resolveSessionProject, type ResolvedSessionProject } from "@SRC/exulu/resolve-session-project";
import type { RoutineHandleInternal } from "@SRC/exulu/routines/routine-handle";
import { buildSaveSessionFile } from "@SRC/exulu/session-file-write";
import { agentAllowsGuestFiles } from "@SRC/exulu/guest-session-files";
import { createRoutineStatusTool } from "./routine-status-tool";
import { buildToolUpload } from "./tool-upload";
import { truncateToolOutput } from "@SRC/utils/truncate-tool-output";
import { guardToolOutput } from "@SRC/exulu/tool-output-offload";
import { buildAuthToolModelOutput } from "./auth-tool-model-output";
import { buildRetrievalModelOutput } from "@EE/agentic-retrieval/model-output";
import { createSessionFileReadTool } from "./session-file-read-tool";
import { createParseDocumentTool, binaryDocumentBashHint } from "./parse-document-tool";
import { createViewDocumentPageTool } from "./view-document-page-tool";
import { deriveContextBudget } from "@SRC/exulu/context-budget";
import { getAuditLogger } from "@SRC/exulu/audit/logger";
import { emitToolCallAudit } from "@SRC/exulu/audit/emit-tool-call";
import { isInterimToolStatus, isToolProgress } from "@SRC/exulu/document-cache/progress";

/** Full-shape check, so a real tool output that merely has `status: "reading"` is not mistaken for progress. */
const isReadingProgress = (value: unknown): boolean => {
  // Generic progress any tool may yield (`toolProgress(...)`).
  if (isToolProgress(value)) return true;
  if (!isInterimToolStatus(value)) return false;
  const v = value as unknown as Record<string, unknown>;
  return typeof v.filename === "string" && typeof v.pagesDone === "number" && typeof v.pagesTotal === "number";
};
import { extractClientInfo } from "@SRC/exulu/audit/client-info";

// Model-facing output for a tool: the auth builder (scrub text) wraps the retrieval
// slimmer, so an auth-wrapped search tool keeps both. `onRetrievalSaved` reports
// the tokens a slimmed search result saved, with the tool call id so a caller can
// tell a repeated conversion of the same result from a new one.
export type RetrievalHooks = {
  onRetrievalSaved?: (savedTokens: number, toolCallId: string) => void;
  onRetrievalCapped?: (cappedTokens: number, toolCallId: string) => void;
  /** Token budget for the hits a search result shows the model; absent = no cap. */
  retrievalCapTokens?: number;
  /** Optimization's utility model id; the search pipeline's micro-calls use it unless the tool sets its own. */
  utilityModelId?: string;
  /** Number of micro-calls that ran on that model, reported once per search run. */
  onUtilityCalls?: (count: number) => void;
};

/**
 * One answer to "can this tool return a sign-in (Connect or credential) output?", used both
 * where the converter attaches `toModelOutput` and inside `buildToolModelOutput`.
 */
export const canReturnSignInOutput = (tool: Pick<ExuluTool, "id" | "category" | "authentication">): boolean =>
  !!tool.authentication || tool.category === CONNECTOR_TOOL_CATEGORY || tool.id.startsWith("sidekick_connector_");

export const buildToolModelOutput = (tool: ExuluTool, hooks?: RetrievalHooks) => {
  // The retrieval builder is synchronous, so the id set just before it runs is the id it reports for.
  let currentCallId = "";
  const retrieval =
    tool.id === "agentic_context_search"
      ? buildRetrievalModelOutput({
          onSaved: hooks?.onRetrievalSaved ? (n) => hooks.onRetrievalSaved!(n, currentCallId) : undefined,
          onCapped: hooks?.onRetrievalCapped ? (n) => hooks.onRetrievalCapped!(n, currentCallId) : undefined,
          capTokens: hooks?.retrievalCapTokens,
        })
      : undefined;
  // Connector tools have no `authentication` config, but their connect output has the same shape
  // ({ result, oauth: { authorizationUrl } }) and the model must not see the address either.
  const auth = canReturnSignInOutput(tool) ? buildAuthToolModelOutput(tool) : undefined;
  return (arg: { toolCallId: string; input: unknown; output: any }) => {
    currentCallId = arg.toolCallId;
    // Chat gets a small thumbnail. The full image travels through
    // imageAttachmentGuard, never as base64 text in the tool transcript.
    if (tool.id === SCREENSHOT_TOOL_NAME) {
      return { type: "text" as const, value: arg.output?.result ?? "No preview available." };
    }
    if (auth) {
      const out = auth(arg);
      if (out.type === "text" || !retrieval) return out;
    }
    return retrieval ? retrieval(arg) : { type: "json" as const, value: arg.output ?? null };
  };
};

/**
 * Tools whose outputs are consumed inline by the model and must NOT be
 * offloaded to session files. Agentic retrieval chunks feed the answer and
 * its citations directly; capping them just forces read_session_file
 * round-trips (2026-07-08 decision, amends context-window spec §2's
 * "every tool" rule).
 */
/**
 * Tool ids whose output never goes through `guardToolOutput`.
 *
 * Exported for its test: claim-check depends on this set. `guardToolOutput`
 * replaces an over-cap output with `{ truncated, notice, preview }` — no
 * `result` key — which claim-check's `retrievedIdsOf` skips, so dropping
 * `agentic_context_search` from here (a plausible future cost decision) would
 * silently stop claim checks on exactly the large turns the feature was built
 * for: every gate green, no log line. The coupling is asserted in
 * convert-exulu-tools-to-ai-sdk-tools.test.ts so it fails loudly instead.
 */
export const OUTPUT_OFFLOAD_EXEMPT_TOOL_IDS = new Set([
  "agentic_context_search",
  SCREENSHOT_TOOL_NAME, // bounded UI thumbnail; never create a session file for it
]);



/**
 * Resolves each config row's `value`. Works on copies and returns them: the
 * entry it is given may be shared (a code agent's tools live for the whole
 * process), and a decrypted secret written onto it would outlive the call.
 */
export const hydrateVariables = async (tool: ExuluAgentToolConfig): Promise<ExuluAgentToolConfig> => {
  const { db } = await postgresClient();
  const promises = tool.config.map(async (row) => {
    const toolConfig = { ...row };
    if (!toolConfig.variable) {
      return toolConfig;
    }

    const variableName = toolConfig.variable;
    const type = toolConfig.type;

    if (type === "boolean") {
      toolConfig.value =
        toolConfig.variable === "true" || toolConfig.variable === true || toolConfig.variable === 1;
      return toolConfig;
    } else if (type === "number") {
      toolConfig.value = parseInt(toolConfig.variable.toString());
      return toolConfig;
    } else if (type === "string") {
      toolConfig.value = toolConfig.variable;
      return toolConfig;
    } else if (type === "json") {
      if (typeof toolConfig.variable === "object") {
        toolConfig.value = toolConfig.variable;
        return toolConfig;
      }
      try {
        toolConfig.value = JSON.parse(toolConfig.variable.toString());
      } catch (err) {
        console.warn(
          `[EXULU] Config option "${toolConfig.name}" holds invalid JSON — falling back to the tool's declared default.`,
          err,
        );
        toolConfig.value = undefined;
      }
      return toolConfig;
    }

    const variable = await db.from("variables").where({ name: variableName }).first();

    if (!variable) {
      throw new Error(
        "Variable " +
        variableName +
        " not found in hydrateVariables method, with type " +
        type +
        ".",
      );
    }

    // Get the API key from the variable (decrypt if encrypted)
    let value = variable.value;

    if (variable.encrypted) {
      const bytes = CryptoJS.AES.decrypt(variable.value, process.env.NEXTAUTH_SECRET);
      value = bytes.toString(CryptoJS.enc.Utf8);
    }

    toolConfig.value = value;

    return toolConfig;
  });
  return { ...tool, config: await Promise.all(promises) };
};

/**
 * Whether an approval tool's rule covers this call. A tool with
 * `needsApprovalOnlyWhen` asks only for the calls that check names; a call whose
 * approval was already answered always counts, because the SDK asks again
 * before it runs an approved call and reads "no approval needed" as a denial
 * (approval-revalidation.ts). The conversation may have grown in between (a
 * search in the same step can make the address known), so the check alone
 * could change its answer.
 */
export const approvalApplies = async (
  tool: Pick<ExuluTool, "needsApprovalOnlyWhen">,
  input: unknown,
  opts: { toolCallId: string; messages: unknown[] },
): Promise<boolean> => {
  if (!tool.needsApprovalOnlyWhen) return true;
  if (answeredApprovalToolCallIds(opts.messages as any).has(opts.toolCallId)) return true;
  return (await tool.needsApprovalOnlyWhen(input, opts)) === true;
};

export const convertExuluToolsToAiSdkTools = async (
  currentTools: ExuluTool[] | undefined,
  currentSkills: ExuluSkill[] | undefined,
  approvedTools: string[] | undefined,
  allExuluTools: ExuluTool[] | undefined,
  configs: ExuluAgentToolConfig[] | undefined,
  contexts?: ExuluContext[],
  user?: User,
  exuluConfig?: ExuluConfig,
  sessionID?: string,
  req?: Request,
  project?: string,
  sessionItems?: string[],
  model?: LanguageModel,
  agent?: ExuluAgent,
  memoryItems?: VectorSearchChunkResult[],
  contextWindow?: number,
  disabledTools?: string[],
  /** Owner of the session — session files are namespaced by owner, not by the speaker. */
  sessionOwnerId?: number | string,
  /** Approved memory cards → edits keyed by toolCallId (spec §3.2). */
  memoryDecisions?: Map<string, MemoryDecision>,
  /** Approved skill cards → the user's name/description/visibility choices, keyed by toolCallId. */
  skillDecisions?: Map<string, SkillDecision>,
  /**
   * Builds the `routine` object for a tool when this turn is part of a
   * routine run (routines/routine-handle.ts); undefined otherwise.
   */
  routineHandleFactory?: (actor: { kind: "tool"; id: string } | { kind: "agent" }) => RoutineHandleInternal,
  /**
   * The access-checked project of this turn, resolved once by the caller (generate-stream
   * also needs its name for the prompt). Omit to have it resolved here; null = no project.
   */
  resolvedProject?: ResolvedSessionProject | null,
  /** One decision per turn (generate-stream computes it): this turn is part of a routine run. */
  inRoutineRun?: boolean,
  /** Chat stream only: lets the turn's savings ledger hear about slimmed search results. */
  hooks?: RetrievalHooks,
  /** Sidekick turns only: where the user is in the app (ee/sidekick/context.ts). */
  sidekickContext?: SidekickContext,
  /**
   * Who may let a skill request action that changes data run this turn, chosen by the
   * caller (ChangingActions in skill-actions/tool.ts); absent = "refuse". "ask" from a
   * guest request or without a user is still "refuse": nobody there can approve.
   */
  changingActions?: ChangingActions,
  /**
   * The turn's skill request actions, when the caller already loaded them (generate-stream
   * also lists them in the prompt). Omit to have them loaded here.
   */
  requestActions?: LoadedRequestActions,
  /** Approved Sidekick decide cards → what each card showed of a skill's request actions, keyed by toolCallId. */
  integrationReviews?: Map<string, CardDecision>,
  /**
   * A person is looking at this turn and can press a Connect button: the streaming chat only,
   * outside routine runs. Absent = false: a connector tool without a connection then refuses in
   * words (channels, the non-streaming API, agents called as tools, routines, direct calls).
   */
  canAnswerCards?: boolean,
): Promise<Record<string, Tool>> => {
  if (!currentTools) return {};

  if (!allExuluTools) {
    allExuluTools = [];
  }

  if (!contexts) {
    contexts = [];
  }

  const budget = deriveContextBudget(contextWindow);
  const toolOutputCharLimit = budget.toolOutputCapTokens * 4;

  // Eagerly create the shared session sandbox so the OUTER agent can read/write
  // files (and run skill scripts — it executes skills directly, there is no skill
  // sub-agent) under a per-session tree with the same S3 persistence pipeline.
  // GATED on the agent's `sandbox_enabled` flag (pure opt-in, default off): a
  // knowledge-only agent gets no sandbox and won't be tempted into spurious shell
  // calls. Undefined/false → no sandbox. Skill execution requires this enabled.
  // One access-checked project id per turn for the sandbox AND the document tools. The
  // sandbox is one per session, so it follows the session OWNER's access, not the
  // speaker's. Never the raw `project`: a deleted or inaccessible project must look
  // like no project everywhere.
  const turnProject =
    resolvedProject !== undefined
      ? resolvedProject
      : sessionID
        ? await resolveSessionProject({ projectId: project, ownerId: sessionOwnerId ?? user?.id, owner: user, speaker: user })
        : null;
  const sandboxProjectId = turnProject?.id ?? null;
  // One mutable holder per turn, shared by the file tools and the project tools: create_project
  // sets it, so project/<name> resolves against the new project later in the same turn.
  const turnProjectHolder = createTurnProject(turnProject);

  let sharedSessionSandbox:
    | Awaited<ReturnType<typeof createSessionSandbox>>
    | undefined;
  if (sessionID && exuluConfig && agent?.sandbox_enabled === true) {
    try {
      sharedSessionSandbox = await createSessionSandbox(
        sessionID,
        currentSkills || [],
        exuluConfig,
        sessionOwnerId ?? user?.id,
        // Same agent descriptor the tool-call audit emitter uses below, so a
        // skill.sandbox.created event can be joined to the agent that caused it.
        agent ? { id: agent.id, name: agent.name, slug: (agent as any).slug } : undefined,
        { projectId: sandboxProjectId },
      );
    } catch (err) {
      console.error(
        "[EXULU] Failed to eagerly create shared skill sandbox; outer agent will not have readFile/writeFile available.",
        err,
      );
    }
  }

  const disabled = new Set(disabledTools ?? []);

  // Project scope: when the session belongs to a project, its items become an
  // additional source for the agentic retrieval pipeline (EE-only by design —
  // the legacy basic project tool was removed; see the 2026-07-07 design spec).
  let projectScope: ProjectScope | undefined;
  if (project && !disabled.has("agentic_context_search")) {
    const { db } = await postgresClient();
    const projectRow = await db.from("projects").where("id", project).first();
    let rawItems: unknown = projectRow?.project_items;
    if (typeof rawItems === "string") {
      try {
        rawItems = JSON.parse(rawItems);
      } catch {
        rawItems = undefined;
      }
    }
    if (projectRow && Array.isArray(rawItems) && rawItems.length > 0) {
      projectScope = {
        id: projectRow.id,
        name: projectRow.name,
        description: projectRow.description ?? undefined,
        customInstructions: projectRow.custom_instructions ?? undefined,
        items: rawItems as string[],
        kbProfileDefaults: buildProjectKbProfileDefaults(rawItems as string[]),
      };
    }
  }

  // Managed pools are an opt-in source for their assigned agent. The
  // general search pipeline otherwise includes every newly registered KB.
  const memoryContext = agent?.memory ? contexts.find((c) => c.id === agent.memory) : undefined;
  contexts = contexts.filter((c) => !isManagedMemoryPool(c));
  if (agent?.memory) {
    if (!memoryContext) {
      console.warn(
        `[EXULU] memory: context "${agent.memory}" configured on agent "${agent.id}" was not found; memory tools off for this turn.`,
      );
    } else if (user?.id) {
      const check = checkMemoryBase(memoryContext);
      if (check.ok) {
        for (const memoryTool of createMemoryTools({ agent, context: memoryContext, user })) {
          if (!disabled.has(memoryTool.id)) {
            currentTools = currentTools ?? [];
            currentTools.push(memoryTool);
          }
        }
      } else {
        console.warn(
          `[EXULU] memory: context "${memoryContext.id}" is not a valid memory base (missing: ${check.missing.join(", ")}); memory tools not registered.`,
        );
      }
    }
  }

  // Per-context knowledge-base read and write tools (create_<ctx>_item /
  // update_<ctx>_item / get_<ctx>_item / find_<ctx>_items), expanded from the
  // agent's knowledge_base_editor config entry — write access implies read, so
  // the two read tools come with the first write switch. Explicit opt-in per
  // context; vanished contexts are skipped inside the collector.
  for (const kbWriteTool of collectKbWriteTools(agent, contexts, { sessionOwnerId })) {
    if (!disabled.has(kbWriteTool.id)) {
      currentTools.push(kbWriteTool);
    }
  }
  // Skill authoring (skill_list / skill_read / skill_create / skill_update),
  // expanded from the agent's skill_author config entry.
  for (const skillTool of collectSkillAuthorTools(agent)) {
    if (!disabled.has(skillTool.id)) {
      currentTools.push(skillTool);
    }
  }
  // The Sidekick's own tools (read, playbook, agent create/update); none for any other agent.
  for (const sidekickTool of collectSidekickTools(agent, {
    approvedTools, context: sidekickContext, user, config: exuluConfig, sessionDir: sharedSessionSandbox?.sessionDir,
    renderArtifact: artifactRenderer(req),
  })) {
    if (!disabled.has(sidekickTool.id)) {
      currentTools.push(sidekickTool);
    }
  }

  console.log("[EXULU] Convert tools array to object, session items", sessionItems);
  if (sessionItems) {
    const sessionItemsRetrievalTool = await createSessionItemsRetrievalTool({
      user: user,
      role: user?.role?.id,
      contexts: contexts,
      items: sessionItems,
    });
    if (sessionItemsRetrievalTool && !disabled.has(sessionItemsRetrievalTool.id)) {
      currentTools.push(sessionItemsRetrievalTool);
    }
  }

  const sessionFileReadTool = createSessionFileReadTool({ sessionID, user, exuluConfig, ownerId: sessionOwnerId, projectId: sandboxProjectId, turnProject: turnProjectHolder });
  if (sessionFileReadTool && !disabled.has(sessionFileReadTool.id)) {
    currentTools.push(sessionFileReadTool);
  }

  const parseDocumentTool = createParseDocumentTool({ sessionID, user, exuluConfig, ownerId: sessionOwnerId, projectId: sandboxProjectId, turnProject: turnProjectHolder });
  if (parseDocumentTool && !disabled.has(parseDocumentTool.id)) {
    currentTools.push(parseDocumentTool);
  }

  // Inside a routine run with configured work statuses the agent may set
  // the run's status itself (spec 2026-11-16-routine-work-status-design).
  const routineStatusTool = createRoutineStatusTool(routineHandleFactory?.({ kind: "agent" }));
  if (routineStatusTool && !disabled.has(routineStatusTool.id)) {
    currentTools.push(routineStatusTool);
  }

  // Project sessions only, and only when the SPEAKER may write to the project (the session
  // owner may have been granted less than the colleague continuing the session).
  // Invariant: the speaker's SESSION write access is not re-checked here or in the tool. The
  // single check is the agent run route in src/exulu/routes.ts (registerAgentRunRoute,
  // checkRecordAccess(session, "write", user), near line 808), which covers both the streaming
  // and the sync turn; the other checkRecordAccess(…, "write", …) near line 1245 belongs to the
  // compaction route, which runs no tools. Routine steps (ee/workers.ts, generateStream near line
  // 1896) do NOT pass through that check: they run as the routine's identity in its own session.
  const saveToProjectTool = createSaveToProjectTool({
    sessionID,
    user,
    req,
    exuluConfig,
    ownerId: sessionOwnerId,
    project: turnProject,
    disabled,
    turnProject: turnProjectHolder,
  });
  if (saveToProjectTool) {
    currentTools.push(saveToProjectTool);
  }

  // Opt-in per agent (an entry with id "create_project" in agent.tools), session owner only, only
  // while the session has no project. The same predicate decides the prompt sentence.
  const createProjectTool = createCreateProjectTool({
    sessionID,
    user,
    req,
    exuluConfig,
    ownerId: sessionOwnerId,
    agentTools: agent?.tools,
    project: turnProject,
    sessionProjectId: project,
    routineRun: inRoutineRun ?? Boolean(routineHandleFactory),
    disabled,
    turnProject: turnProjectHolder,
  });
  if (createProjectTool) {
    currentTools.push(createProjectTool);
  }

  const viewDocumentPageTool = createViewDocumentPageTool({ sessionID, user, exuluConfig, ownerId: sessionOwnerId, projectId: sandboxProjectId, turnProject: turnProjectHolder });
  if (viewDocumentPageTool && !disabled.has(viewDocumentPageTool.id)) {
    currentTools.push(viewDocumentPageTool);
  }

  // Which retrieval search this turn actually builds — skill actions may read
  // exactly the contexts the agent's own tools reach (deriveConnectedContextIds).
  let agenticSearchActive = false;
  let projectSearchContextIds: string[] | undefined;
  console.log("[EXULU] Creating agentic search tool", contexts?.length, model);
  if ((contexts.length || memoryContext) && model && !disabled.has("agentic_context_search")) {
    const index = currentTools.findIndex((tool) => tool.id === "agentic_context_search");
    if (index !== -1) {
      // Case 2: the agent has agentic retrieval configured — the project (when
      // present) rides the same instance as an additional source.
      const agenticSearchTool = createAgenticRetrievalTool({
        contexts: contexts.filter((context) => context.id !== agent?.memory), // memory is searched by the memory phase, not as a KB
        memoryContext,
        user: user,
        role: user?.role?.id,
        model: model,
        preselected: sessionItems,
        memoryItems: memoryItems,
        projectScope,
        utilityModelId: hooks?.utilityModelId,
        onUtilityCalls: hooks?.onUtilityCalls,
      });
      if (agenticSearchTool) {
        agenticSearchActive = true;
        currentTools[index] = {
          ...currentTools[index], // important to keep the original tool config
          ...agenticSearchTool,
        };
      }
    } else if (projectScope) {
      // Case 1: no agentic retrieval configured, but the chat has a project —
      // auto-inject an instance scoped to the project's knowledge. Zod defaults
      // are the preset (no stored config exists for a pushed tool).
      const projectContextIds = new Set(
        projectScope.items.map((gid) => {
          const i = gid.indexOf("/");
          return i === -1 ? gid : gid.slice(0, i);
        }),
      );
      const scopedContexts = contexts.filter(
        (c) => projectContextIds.has(c.id) && c.id !== agent?.memory,
      );
      if (scopedContexts.length > 0) {
        const projectSearchTool = createAgenticRetrievalTool({
          contexts: scopedContexts,
          memoryContext,
          user: user,
          role: user?.role?.id,
          model: model,
          preselected: [...(sessionItems ?? []), ...projectScope.items],
          memoryItems: memoryItems,
          projectScope,
          utilityModelId: hooks?.utilityModelId,
          onUtilityCalls: hooks?.onUtilityCalls,
        });
        if (projectSearchTool) {
          projectSearchContextIds = scopedContexts.map((c) => c.id);
          currentTools.push(projectSearchTool);
        }
      }
    }
  } else {
    // Double check to remove the agentic search tool if it
    // was enabled but no contexts or model are available.
    const agenticSearchTool = currentTools.find((tool) => tool.id === "agentic_context_search");
    if (agenticSearchTool) {
      currentTools.splice(currentTools.indexOf(agenticSearchTool), 1);
    }
  }

  // Skill actions (actions.yaml): one run_skill_action tool. Script actions need the
  // sandbox and come from the declarations pinned at download time (never from the
  // session copy the agent can write); a broken pinned actions.yaml is worth telling
  // the agent about. Request actions are read from storage and sent by the backend,
  // so they are offered with or without a sandbox. Pushed into currentTools, so the
  // tool passes the approval, guard and audit wrapper below like every tool.
  if (!disabled.has(RUN_SKILL_ACTION_TOOL_ID)) {
    const loadedActions = sharedSessionSandbox
      ? loadSkillActions(sharedSessionSandbox.sessionDir, currentSkills ?? [], sharedSessionSandbox.skillActions)
      : { bySkill: {}, problems: [] };
    const turnRequestActions =
      requestActions ?? (await loadTurnRequestActions(currentSkills, exuluConfig, false)).actions;
    const hasScriptActions = Object.values(loadedActions.bySkill).some((s) =>
      Object.values(s.actions).some((a) => a.kind === "run"),
    );
    const hasRequestActions = Object.keys(turnRequestActions).length > 0;
    if (hasScriptActions || hasRequestActions || loadedActions.problems.length > 0) {
      const contextIds = contexts.map((c) => c.id);
      const editor = parseKbEditorConfig(agent?.tools as any);
      const auditLogger = getAuditLogger(exuluConfig ?? {});
      // Gated like the tool-call audit of this tool.
      const audit = auditLogger.shouldAuditTool(RUN_SKILL_ACTION_TOOL_ID)
        ? (event: SkillRequestAuditEvent) => auditLogger.record(buildSkillRequestEvent(event))
        : undefined;
      currentTools.push(
        createRunSkillActionTool({
          handle: sharedSessionSandbox,
          loaded: loadedActions,
          requestActions: turnRequestActions,
          // Re-reads the skill row and its declaration right before each send.
          sendRequest: createFreshRequestSender({
            getDb: async () => (await postgresClient()).db,
            store: exuluConfig?.fileUploads ? s3SkillFileStore(exuluConfig) : undefined,
            agent: agent ? { id: agent.id, name: agent.name } : undefined,
            audit,
          }),
          changingActions: effectiveChangingActions(changingActions, req as any, user),
          // A changing call refused before the sender (no approver) is audited like a sent one.
          audit,
          agent: agent ? { id: agent.id, name: agent.name } : undefined,
          contexts,
          connectedContextIds: deriveConnectedContextIds({
            contextIds,
            memoryContextId: agent?.memory,
            editorContextIds: editor.enabled
              ? Object.keys(editor.knowledgeBases).filter((id) => contextIds.includes(id))
              : [],
            disabledToolIds: disabled,
            agenticSearch: agenticSearchActive
              ? { config: configs?.find((c) => c.id === "agentic_context_search") }
              : undefined,
            projectSearchContextIds,
          }),
          // Same head/tail rules as the bash wrapper below; the tool hands each stream
          // its share of the guard's cap so the whole result (links included) fits.
          truncate: (text, kind, charLimit) =>
            kind === "stdout"
              ? truncateToolOutput(text, budget.contextWindow, RUN_SKILL_ACTION_TOOL_ID, 0.10, charLimit)
              : truncateToolOutput(text, budget.contextWindow, `${RUN_SKILL_ACTION_TOOL_ID} stderr`, 0.40, charLimit),
          resultCharLimit: toolOutputCharLimit,
        }),
      );
    }
  }

  // Connector tools: the reviewed tools of every connector row in agent.tools, per person. Guests
  // (the rule request actions use) get none. Pushed into currentTools, so they pass the approval,
  // guard and audit wrapper below like every tool.
  if (
    agent &&
    user &&
    !treatAsGuest(req as any, user) &&
    Array.isArray(agent.tools) &&
    (agent.tools as Array<{ type?: string }>).some((t) => t?.type === CONNECTOR_TOOL_TYPE)
  ) {
    const auditLogger = getAuditLogger(exuluConfig ?? {});
    const connectorTools = await createConnectorTools({
      db: (await postgresClient()).db,
      agent: { id: agent.id, name: agent.name, tools: agent.tools },
      user,
      changing: effectiveChangingActions(changingActions, req as any, user),
      canAnswerCards: canAnswerCards === true && !inRoutineRun,
      inRoutine: inRoutineRun === true,
      guest: false,
      // Gated like the tool-call audit of the tool itself.
      audit: (event) => {
        if (auditLogger.shouldAuditTool(event.toolId)) auditLogger.record(buildConnectorCallEvent(event));
      },
    });
    // A platform tool always wins a name: a connector tool whose id or name is already taken in this
    // turn (or is an id the converter special-cases) is not offered. First connector wins as well.
    const taken = new Set<string>(["agentic_context_search", "readFile", "writeFile", "bash", RUN_SKILL_ACTION_TOOL_ID]);
    for (const t of [...(currentTools ?? []), ...(allExuluTools ?? [])]) {
      taken.add(t.id);
      taken.add(t.name);
      taken.add(sanitizeToolName(t.name));
    }
    for (const c of configs ?? []) taken.add(c.id);
    for (const tool of connectorTools) {
      if (disabled.has(tool.id)) continue;
      const names = [tool.id, tool.name, sanitizeToolName(tool.name)];
      if (names.some((n) => taken.has(n)) || isMemoryToolId(tool.id)) {
        console.warn(`[EXULU] Connector tool "${tool.id}" not offered: the name is already used by another tool.`);
        continue;
      }
      names.forEach((n) => taken.add(n));
      currentTools.push(tool);
    }
  }

  const sanitizedTools = currentTools
    ? currentTools.map((tool) => ({
      ...tool,
      name: sanitizeToolName(tool.name),
    }))
    : [];

  console.log(
    "[EXULU] Sanitized tools",
    sanitizedTools.map((x) => x.name + " (" + x.id + ")"),
  );

  console.log("[EXULU] Approved tools", approvedTools);

  // Expose the shared sandbox's readFile/writeFile/bash to the OUTER agent. It
  // executes skills directly (no skill sub-agent), so it needs bash to run skill
  // scripts, plus readFile/writeFile to read inputs and save outputs (e.g. "store
  // the result as a .md file"). Files land under the session dir with the same S3
  // persistence + presigned URL pipeline. Only present when the agent has
  // sandbox_enabled — otherwise the block above leaves sharedSessionSandbox
  // undefined and this becomes {}.
  const sandboxTools: Record<string, any> = sharedSessionSandbox
    ? {
        readFile: {
          ...sharedSessionSandbox.tools.readFile,
          needsApproval: false,
          execute: async (args: any, opts: any) => {
            const origExecute = sharedSessionSandbox.tools.readFile.execute as
              | ((input: any, options: any) => Promise<any>)
              | undefined;
            if (!origExecute) throw new Error('readFile execute is undefined');
            const result = await origExecute(args, opts);
            if (typeof result?.content === 'string') {
              return {
                ...result,
                content: truncateToolOutput(result.content, budget.contextWindow, 'readFile', 0.05, toolOutputCharLimit),
              };
            }
            return result;
          },
        },
        writeFile: { ...sharedSessionSandbox.tools.writeFile, needsApproval: false },
        bash: {
          ...sharedSessionSandbox.tools.bash,
          needsApproval: false,
          execute: async (args: any, opts: any) => {
            const origExecute = sharedSessionSandbox.tools.bash.execute as
              | ((input: any, options: any) => Promise<any>)
              | undefined;
            if (!origExecute) throw new Error('bash execute is undefined');
            const result = await origExecute(args, opts);
            const rawStdout = typeof result?.stdout === 'string' ? result.stdout : '';
            const rawStderr = typeof result?.stderr === 'string' ? result.stderr : '';
            // Nudges agents off grep/cat against PDF/Office session files — those are
            // binary and silently return nothing or garbage, which otherwise reads as
            // "not found yet" and invites retrying the same command many times over
            // (2026-09-14 incident: ~25 repeats blew a turn's context to 1.4M tokens).
            const hint = binaryDocumentBashHint(String((args as { command?: string } | undefined)?.command ?? ''), rawStdout, rawStderr);
            const stderrWithHint = hint ? [rawStderr, hint].filter(Boolean).join('\n\n') : rawStderr;
            return {
              ...result,
              ...(typeof result?.stdout === 'string' && {
                stdout: truncateToolOutput(rawStdout, budget.contextWindow, 'bash', 0.10, toolOutputCharLimit),
              }),
              ...((typeof result?.stderr === 'string' || hint) && {
                stderr: truncateToolOutput(stderrWithHint, budget.contextWindow, 'bash stderr', 0.40, toolOutputCharLimit),
              }),
            };
          },
        },
      }
    : {};

  return {
    ...sandboxTools,
    ...sanitizedTools?.reduce((prev, cur) => {
      let toolVariableConfig = configs?.find((config) => config.id === cur.id);

      // Allows a dev to set a config option for an ExuluTool that overwrites the default tool description.
      const userDefinedConfigDescription = toolVariableConfig?.config.find(
        (config) => config.name === "description",
      )?.value;
      const defaultConfigDescription = toolVariableConfig?.config.find(
        (config) => config.name === "description",
      )?.default;
      const toolDescription = cur.description;
      const description =
        userDefinedConfigDescription || defaultConfigDescription || toolDescription;

      // Treat the stored agent policy like a grant for new calls only. The
      // SDK must still revalidate a previously answered approval.
      const approvedForSession = automaticWebSearch(cur.id, toolVariableConfig) ||
        (approvedTools?.includes("tool-" + cur.name) ?? false);
      console.log(
        "[EXULU] Tool",
        cur.name,
        "needs approval",
        cur.needsApprovalFn ? "per call" : isMemoryToolId(cur.id) ? true : approvedForSession ? "only answered calls" : !!cur.needsApproval,
      );
      return {
        ...prev,
        [cur.name]: {
          ...cur.tool,
          description,
          // The approvedTools array uses the tool.name lookup as the frontend
          // Vercel AI SDK uses the sanitized tool name as the key, so this matches.
          // Never a plain `false` for a tool the user allowed for this chat: the
          // SDK re-validates an ANSWERED approval by calling needsApproval again
          // and reads `false` as "deny" — see approval-revalidation.ts.
          needsApproval: cur.needsApprovalFn
            ? (input: unknown, opts: { toolCallId: string; messages: unknown[] }) => cur.needsApprovalFn!(input, opts)
            : isMemoryToolId(cur.id)
              ? true
              : async (input: unknown, opts: { toolCallId: string; messages: unknown[] }) =>
                  needsApprovalForCall({
                    toolCallId: opts.toolCallId,
                    messages: opts.messages,
                    // alwaysAskWhen only removes the "allowed for this chat" shortcut for
                    // that call; an answered approval still reads as true, so no denial loop.
                    approvedForSession: approvedForSession && !cur.alwaysAskWhen?.(input),
                    requiresApproval: !!cur.needsApproval && (await approvalApplies(cur, input, opts)),
                  }),
          // Auth-wrapped tools: the model sees scrub text instead of the
          // credentialRequest/oauth payload; the UI stream keeps the raw
          // output (spec 2026-07-22 §1.2).
          ...(canReturnSignInOutput(cur) || cur.id === "agentic_context_search" || cur.id === SCREENSHOT_TOOL_NAME
            ? { toModelOutput: buildToolModelOutput(cur, hooks) }
            : {}),
          async *execute(inputs: any, options: any) {
            // generator function allows to use yield to stream tool call results
            console.log(
              "[EXULU] Executing tool",
              cur.name,
              "with inputs",
              inputs,
              "and options",
              options,
            );
            const __auditStart = Date.now();
            let __auditOutput: unknown;
            let __auditStatus: "ok" | "error" = "ok";
            let __auditError: unknown;
            try {
            if (!cur.tool?.execute) {
              console.error("[EXULU] Tool execute function is undefined.", cur.tool);
              throw new Error("Tool execute function is undefined.");
            }

            if (toolVariableConfig) {
              toolVariableConfig = await hydrateVariables(toolVariableConfig || []);
            }

            const upload = buildToolUpload(exuluConfig, user);

            const contextsMap = contexts?.reduce((acc, curr) => {
              acc[curr.id] = curr;
              return acc;
            }, {});

            const toolVariablesConfigData = toolVariableConfig
              ? toolVariableConfig.config.reduce((acc, curr) => {
                acc[curr.name] = curr.value;
                return acc;
              }, {})
              : {};

            const response = await cur.tool.execute(
              {
                ...inputs,
                model: model,
                sessionID: sessionID,
                sessionItems: sessionItems,
                memory: memoryItems,
                memoryDecision: memoryDecisions?.get(options?.toolCallId ?? ""),
                skillDecision: skillDecisions?.get(options?.toolCallId ?? ""),
                // Like the decisions above: set after the input, from the approval only.
                integrationReview: integrationReviews?.get(options?.toolCallId ?? ""),
                req: req,
                // Convert config to object format if a config object
                // is available, after we added the .value property
                // by hydrating it from the variables table.
                allExuluTools,
                currentTools,
                user,
                contexts: contextsMap,
                upload,
                // Reads a shared artifact by name as the calling user and records the use (exulu/artifact-reader.ts).
                artifacts: buildToolArtifactsFor(exuluConfig, user, { id: cur.id, name: cur.name }),
                // Writes a file into this session's folder (undefined without a session, uploads, a signed-in user, or outside routines/public surface).
                saveSessionFile: buildSaveSessionFile({
                  sessionID,
                  ownerId: sessionOwnerId,
                  user,
                  req,
                  exuluConfig,
                  inRoutineRun: inRoutineRun ?? Boolean(routineHandleFactory),
                  guestFiles: agentAllowsGuestFiles(agent as any),
                }),
                exuluConfig,
                toolVariablesConfig: toolVariablesConfigData,
                // Present only inside a routine run: routine.runs.current.update({ status }).
                routine: routineHandleFactory?.({ kind: "tool", id: cur.id }),
              },
              // `modelInput` is the model's own validated input, before platform values were merged
              // into the first argument. Set here, after `options`, so nothing can pre-set it.
              { ...options, modelInput: inputs },
            );

            // @daniel.jost 
            // todo evtl. so? if response === typeof AgenticRetrievalResult && user.role === external && agent.external.showSources === false

            await updateStatistic({
              name: "count",
              label: cur.name,
              type: STATISTICS_TYPE_ENUM.TOOL_CALL as STATISTICS_TYPE,
              trigger: "agent",
              count: 1,
              user: user?.id,
              role: user?.role?.id,
            });

            const guardCtx = {
              toolName: cur.name,
              contextWindow,
              sessionID,
              user,
              exuluConfig,
            };
            const offloadExempt = OUTPUT_OFFLOAD_EXEMPT_TOOL_IDS.has(cur.id);

            // Check if response is an async generator
            if (response && typeof response === "object" && Symbol.asyncIterator in response) {
              let lastValue;
              let lastYieldWasInterim = false;
              // Iterate through all yielded values from the generator.
              // AI SDK v6 (provider-utils executeTool) reports every yielded value as a
              // preliminary result and the LAST one as the final result; only the final
              // one is recorded for the model, so progress objects are safe to yield.
              for await (const value of response) {
                yield value;
                // Interim "reading" status is UI-only: it is never the result, so it is
                // neither guarded nor audited.
                lastYieldWasInterim = isReadingProgress(value);
                if (!lastYieldWasInterim) lastValue = value;
              }
              if (offloadExempt) {
                __auditOutput = lastValue;
                // A trailing interim would otherwise be taken as the result.
                if (lastYieldWasInterim) yield lastValue;
                return lastValue;
              }
              // Cap + offload the FINAL value — that is what becomes the
              // persisted tool result and what every later turn re-sends.
              const guarded = await guardToolOutput(lastValue, guardCtx);
              if (guarded !== lastValue || lastYieldWasInterim) {
                yield guarded;
              }
              __auditOutput = guarded;
              return guarded;
            } else {
              const guarded = offloadExempt
                ? response
                : await guardToolOutput(response, guardCtx);
              yield guarded;
              __auditOutput = guarded;
              return guarded;
            }
            } catch (error) {
              __auditStatus = "error";
              __auditError = error;
              throw error;
            } finally {
              const __auditLogger = getAuditLogger(exuluConfig ?? {});
              if (__auditLogger.shouldAuditTool(cur.id)) {
                const __emit = emitToolCallAudit(__auditLogger, {
                  durationMs: Date.now() - __auditStart,
                  agent: agent ? { id: agent.id, name: agent.name, slug: (agent as any).slug } : undefined,
                  tool: { id: cur.id, name: cur.name, category: cur.category, authentication: cur.authentication },
                  user,
                  projectId: project ? String(project) : undefined,
                  sessionID,
                  toolCallId: options?.toolCallId,
                  input: inputs,
                  output: __auditOutput,
                  status: __auditStatus,
                  error: __auditError,
                  client: extractClientInfo(req),
                });
                if (__auditLogger.failClosed) {
                  await __emit;
                } else {
                  __emit.catch((error) =>
                    console.error(`[EXULU] audit: tool-call emit failed for "${cur.id}":`, error),
                  );
                }
              }
            }
          },
        },
      };
    }, {}),
    // askForConfirmation
  };
};
