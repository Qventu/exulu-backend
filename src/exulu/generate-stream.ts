import type { User } from "@EXULU_TYPES/models/user";
import type { SidekickContext } from "@EE/sidekick/agent-changes";
import { OPTIMIZATION_OFF, type ResolvedOptimization } from "@EE/session-optimization/resolve";
import { classifyFilePart } from "./file-part";
import { dropEmptyMessages } from "./stored-messages";
import { mayResignStoredFileKey, resolveFreshFileUrl } from "./stored-file-url";
import { loadFilePartBytes } from "./file-part-fetch";
import { canRegisterSaveToProject } from "@SRC/templates/tools/save-to-project-tool";
import { canRegisterCreateProject, CREATE_PROJECT_PROMPT } from "@SRC/templates/tools/create-project-tool";
import { loadSessionFileListing, sessionFilesScopeSentence } from "./session-file-listing";
import { resolveSessionProject, type ResolvedSessionProject } from "./resolve-session-project";
import { getPresignedUrl } from "@SRC/uppy";
import type { ExuluAgent } from "@EXULU_TYPES/models/agent.ts";
import type { ExuluAgentToolConfig } from "@EXULU_TYPES/models/exulu-agent-tool-config.ts";
import {
    convertToModelMessages,
    type LanguageModel,
    streamText,
    type UIMessage,
    validateUIMessages,
    stepCountIs,
    hasToolCall,
    generateText
} from "ai";
import type { ExuluContext } from "./context.ts";
import { contextGuard, composePrepareSteps } from "./context-guard";
import { createTurnLedger, type TurnLedger, ledgerStep, estimateToolTokens } from "./optimization-ledger";
import { estimateTokens } from "./context-budget";
import { utilityModelId, resolveUtilityModel, withUtilityFallback } from "@EE/session-optimization/utility-model";
import { resolveModel } from "./resolve-model";
import { dedupeSearchHitsStep } from "@EE/session-optimization/dedupe-search-hits";
import { collapseOldToolOutputs } from "@EE/session-optimization/collapse-old-tool-outputs";
import type { ExuluConfig } from "./app";
import type { ExuluTool } from "./tool";
import type { ExuluSkill } from "@EXULU_TYPES/skill";
import { postgresClient } from "@SRC/postgres/client.ts";
import { isRunSessionMetadata } from "./routines/run-session";
import { resolveRoutineHandleFactory } from "./routines/routine-handle";
import { setSessionCurrentTask, sessionTaskLabelEnabled } from "./task-description.ts";
import { autoDeclineStaleApprovals } from "./auto-decline-stale-approvals";
import { sliceHistoryAtCheckpoint, deriveContextBudget, contextOccupancy, ContextCompactionRequiredError, tokensForChars } from "./context-budget";
import { guardExtractedFileText } from "./tool-output-offload";
import { extractDocument } from "./attachment-text";
import { credentialGuardrailBlock } from "./auth/guardrail";
import { APPROVAL_GUARDRAIL, CONTEXT_CITATION_BLOCK, WEB_CITATION_BLOCK, agentHasFileTools, buildSessionFilesIntro, buildSystemPrompt, skillsBlockFor } from "./system-prompt";
import { loadTurnRequestActions } from "@EE/invoke-skills/skill-actions/load";
import { effectiveChangingActions, RUN_SKILL_ACTION_TOOL_ID, type ChangingActions } from "@EE/invoke-skills/skill-actions/tool";
import { attachTurnContext, buildTurnContext, withTurnContext } from "./turn-context";
import { convertExuluToolsToAiSdkTools } from "@SRC/templates/tools/convert-exulu-tools-to-ai-sdk-tools.ts";
import type { Request } from "express";
import { sanitizeAuthPayloadsInUiMessages } from "./auth/sanitize-ui-messages";
import { resolveRetrievalCallBudget, finalAnswerGuard, resolveTurnStepBudget, retrievalBudgetGuard, shouldShowSourcesToUser } from "./resolve-max-steps";
import { resolveProviderOptions } from "./resolve-reasoning-effort";
import { onChatStreamError } from "./stream-error";
import { sanitizeToolName } from "@SRC/utils/sanitize-tool-name";
import { refuseNewAddressesWithoutAsking } from "@SRC/templates/tools/read-web-page-unattended";
import { imageAttachmentGuard } from "./tool-image-attachments";
import { artifactUiPrompt } from "@SRC/skills/artifact-ui";
import type { ExuluStatisticParams } from "@EXULU_TYPES/statistics.ts";
import { updateStatistic } from "./statistics.ts";
import { STATISTICS_TYPE_ENUM, type STATISTICS_TYPE } from "@EXULU_TYPES/enums/statistics.ts";
import { recallMemories } from "./memory/recall";
import { memoryRecallStep } from "./memory/recall-step";
import { cacheMarkerStep, systemForModel } from "./cache-markers";
import { isPublicSurface } from "./public-surface";
import { previousUserTexts } from "./memory/recall-query";
import { responseLanguageInstruction } from "./response-language";
import { collectMemoryDecisions } from "./memory/decisions";
import { collectIntegrationReviews, collectSkillDecisions } from "./skills/decisions";
import { parseSkillAuthorConfig, SKILL_AUTHOR_PROMPT } from "../templates/tools/skill-author-config";
import type { RecallCollector } from "./memory/recall-collector";
import { recordMemoryUsage } from "./memory/usage";
import { randomUUID } from "node:crypto";

/**
  * Convert file parts in messages to OpenAI Responses API compatible format.
  * The OpenAI Responses API doesn't support inline file parts with type 'file'.
  * This function converts:
  * - Document files (PDF, DOCX, etc.) -> text parts with extracted content using officeparser
  * - Image files -> image parts (which ARE supported by Responses API)
  */
/** Exported for tests (generate-stream.file-parts.test.ts). */
export const processFilePartsInMessages = async (
    messages: UIMessage[],
    offloadCtx: {
        contextWindow?: number;
        sessionID?: string;
        /** The speaker of this turn. */
        user?: User;
        /** The session's owner; differs from `user` in a shared session. */
        sessionOwnerId?: number | string;
        exuluConfig?: ExuluConfig;
    },
): Promise<UIMessage[]> => {
    const processedMessages = await Promise.all(
        messages.map(async (message) => {
            // Only process user messages with content array
            if (message.role !== "user" || !Array.isArray(message.parts)) {
                return message;
            }

            const processedParts: UIMessage["parts"] = await Promise.all(
                message.parts.map(async (part: any) => {
                    // If not a file part, return as-is
                    if (part.type !== "file") {
                        return part;
                    }

                    console.log(`[EXULU] Processing part`, part);
                    // Stored URLs are presigned and expire after a day; re-sign so a
                    // continued session (approval, follow-up, later routine step) can
                    // still fetch the file. The refreshed URL is what gets persisted.
                    // The URL is user input, so only the session's own files (owner,
                    // speaker, global/) are re-signed: a hand-made URL to a project file
                    // or another user's file must not come back as a working capability.
                    const uploads = offloadCtx.exuluConfig?.fileUploads;
                    const url = uploads?.s3Bucket
                        ? await resolveFreshFileUrl(part.url, {
                              endpoint: uploads.s3endpoint,
                              bucket: uploads.s3Bucket,
                              sign: (bucket, key) => getPresignedUrl(bucket, key, offloadCtx.exuluConfig!),
                              mayResign: (key) =>
                                  mayResignStoredFileKey(key, {
                                      s3prefix: uploads.s3prefix,
                                      ownerId: offloadCtx.sessionOwnerId ?? offloadCtx.user?.id,
                                      speaker: offloadCtx.user,
                                  }),
                          })
                        : part.url;

                    // Persisted parts may lack `filename` (see classifyFilePart), so the
                    // decision is driven by mediaType with the URL as name fallback.
                    const classified = classifyFilePart(part);
                    console.log(`[EXULU] File part classified as ${classified.kind}: ${classified.filename}`);
                    if (classified.kind === "image") {
                        return {
                            type: "file",
                            mediaType: classified.mediaType,
                            url: url,
                            // Keep the name so later turns/steps still know the file.
                            ...(classified.filename ? { filename: classified.filename } : {}),
                        };
                    }
                    const filename = classified.filename;

                    // For document files, fetch content and extract the text (OCR + VLM
                    // processor when configured, officeparser otherwise — attachment-text.ts).
                    console.log(`[EXULU] Converting file part to text: ${filename}`);
                    try {
                        // Only data: URLs and the workspace's own storage are loaded (with
                        // timeout, byte cap, no redirects): the URL is user input and guest
                        // chats reach this, so it must not become a server-side fetch proxy.
                        const loaded = await loadFilePartBytes(part.url, filename, {
                            store: uploads?.s3Bucket
                                ? { endpoint: uploads.s3endpoint, bucket: uploads.s3Bucket }
                                : undefined,
                            fetchUrl: url,
                        });
                        if (!loaded.ok) {
                            return { type: "text", text: loaded.error };
                        }
                        const bytes = loaded.bytes;

                        const extracted = await extractDocument({
                            bytes,
                            filename,
                            exuluConfig: offloadCtx.exuluConfig,
                            attribution: { user: offloadCtx.user },
                        });
                        console.log(
                            extracted.tooLong
                                ? `[EXULU] ${filename} refused: ${extracted.tooLong.pageCount} pages > cap ${extracted.tooLong.maxPages}`
                                : `[EXULU] Extracted ${filename} via ${extracted.engine} (${extracted.pages.length} page(s), ${extracted.text.length} chars)`,
                        );

                        // Cap + offload (spec §2): a 400-page manual becomes a session
                        // file + preview instead of megabytes of inline prompt.
                        const guardedText = await guardExtractedFileText(filename, extracted.text, offloadCtx);

                        // Return as text part with extracted content wrapped in XML-like tags
                        return {
                            type: "text",
                            text: `<file file name = "${filename}" >\n${guardedText} \n </file>`,
                        };
                    } catch (error) {
                        console.error(`[EXULU] Error processing file ${filename}:`, error);
                        return {
                            type: "text",
                            text: `[Error extracting text from file ${filename}: ${error instanceof Error ? error.message : "Unknown error"}]`,
                        };
                    }
                }),
            );

            const result = {
                ...message,
                parts: processedParts,
            };
            return result;
        }),
    );

    return processedMessages;
}

export const saveChat = async ({
    session,
    user,
    messages,
    model,
}: {
    session: string;
    user: number;
    messages: UIMessage[];
    model?: string;
}) => {
    const { db } = await postgresClient();
    // Save messages sequentially to maintain correct createdAt timestamps.
    // Never persist a part-less shell (a failed stream's empty assistant reply):
    // it would fail validateUIMessages on every later load of the session.
    for (const message of dropEmptyMessages(messages)) {
        const mutation = db
            .from("agent_messages")
            .insert({
                session,
                user,
                content: JSON.stringify(message),
                message_id: message.id,
                title: message.role === "user" ? "User" : "Assistant",
                ...(model ? { model } : {}),
            })
            .returning("id");
        mutation.onConflict("message_id").merge();
        await mutation;
    }
};

// Full ordered history. The previous version had `limit: 50` with NO ORDER BY
// — sessions past 50 messages sent an arbitrary heap-ordered subset to the
// model. Compaction (sliceHistoryAtCheckpoint) keeps the assembled prompt
// bounded, so loading the full session is safe.
/** Timestamp of the newest stored message — files newer than this are flagged as new in the prompt. */
const lastMessageTime = (rows: Array<{ createdAt?: string | Date }>): Date | undefined => {
    let latest: Date | undefined;
    for (const row of rows) {
        if (!row.createdAt) continue;
        const d = new Date(row.createdAt);
        if (!latest || d > latest) latest = d;
    }
    return latest;
};

export const getAgentMessages = async ({
    session,
    user,
    includeAllUsers,
}: {
    session: string;
    user?: number;
    /**
     * Routine-run sessions are multi-author (run identity + approving admin),
     * and saveChat's message_id merge rewrites the user column — per-user
     * filtering would drop resolved approvals from reloaded history. Set by
     * generateStream for run sessions and by workflow resume reloads.
     */
    includeAllUsers?: boolean;
}) => {
    const { db } = await postgresClient();
    console.log("[EXULU] getting agent messages for session: " + session + " and user: " + user);
    const messages = await db
        .from("agent_messages")
        .where(includeAllUsers ? { session } : { session, user: user || null })
        .orderBy([
            { column: "createdAt", order: "asc" },
            { column: "id", order: "asc" },
        ]);
    return messages;
};

export const getSession = async ({ sessionID }: { sessionID: string }) => {
    const { db } = await postgresClient();
    console.log("[EXULU] getting session for session ID: " + sessionID);
    const session = await db.from("agent_sessions").where({ id: sessionID }).first();
    if (!session) {
        throw new Error("Session not found for session ID: " + sessionID);
    }
    return session;
};

export const generateSync = async ({
    prompt,
    req,
    user,
    session,
    inputMessages,
    approvedTools,
    currentTools,
    currentSkills,
    allExuluTools,
    statistics,
    toolConfigs,
    languageModel,
    contexts,
    exuluConfig,
    agent,
    instructions,
    maxStepCount,
    onTokenUsage,
    contextWindow,
    disabledTools,
    sidekickContext,
}: {
    prompt?: string;
    user?: User;
    maxStepCount?: number;
    req?: Request;
    session?: string;
    agent?: ExuluAgent;
    approvedTools?: string[];
    inputMessages?: UIMessage[];
    currentTools?: ExuluTool[];
    currentSkills?: ExuluSkill[];
    allExuluTools?: ExuluTool[];
    statistics?: ExuluStatisticParams;
    toolConfigs?: ExuluAgentToolConfig[];
    languageModel: LanguageModel;
    contexts?: ExuluContext[] | undefined;
    exuluConfig?: ExuluConfig;
    instructions?: string;
    onTokenUsage?: (usage: { inputTokens: number; outputTokens: number }) => Promise<void> | void;
    contextWindow?: number;
    disabledTools?: string[];
    /** Sidekick turns only: where the user is in the app. */
    sidekickContext?: SidekickContext;
    // todo get rid of any
}): Promise<any> => {

    console.log(
        "[EXULU] Called generate sync",
        "with prompt: " + prompt?.slice(0, 100) + "...",
    );

    if (prompt && inputMessages?.length) {
        throw new Error("Message and prompt cannot be provided at the same time.");
    }

    if (!prompt && !inputMessages?.length) {
        throw new Error("Prompt or message is required for generating.");
    }

    let project: string | undefined;
    let sessionItems: string[] | undefined;
    let sessionOwnerId: number | string | undefined;
    let lastTurnAt: Date | undefined;
    // Access-checked project of this turn (null = none/detached/deleted/no access). Resolved
    // once and shared by the sandbox, the document tools and the prompt.
    let resolvedProject: ResolvedSessionProject | null = null;
    if (session) {
        const sessionData = await getSession({ sessionID: session });
        sessionItems = sessionData.session_items;
        project = sessionData.project;
        sessionOwnerId = sessionData.user ?? undefined;
        resolvedProject = await resolveSessionProject({
            projectId: project,
            ownerId: sessionOwnerId ?? user?.id,
            owner: user,
            speaker: user,
        });
    }

    const model = languageModel;

    console.log("[EXULU] Model created for generating sync.");

    let messages: UIMessage[] = inputMessages || [];
    if (messages && session && user) {
        // load the previous messages from the server:
        const previousMessages = await getAgentMessages({
            session,
            user: user.id,
        });
        lastTurnAt = lastMessageTime(previousMessages);

        const previousMessagesContent = previousMessages.map((message) =>
            JSON.parse(message.content),
        );
        // validate messages
        messages = await validateUIMessages({
            // append the new message to the previous messages:
            messages: dropEmptyMessages([...previousMessagesContent, ...messages]),
        });
        const contextBudget = deriveContextBudget(contextWindow);
        const occupancy = contextOccupancy(messages);
        if (occupancy >= contextBudget.blockThreshold) {
            throw new ContextCompactionRequiredError(occupancy, contextBudget);
        }
        messages = sliceHistoryAtCheckpoint(messages);
    }

    console.log(
        "[EXULU] Message count",
        "loaded for generating sync.",
        messages.length,
    );

    const query = prompt;

    // Non-blocking: generate and persist a privacy-safe task description for the dashboard
    if (session && query) {
        setSessionCurrentTask({
            session,
            userMessage: query,
            model: model,
        }).catch(() => { });
    }

    const { db: memoryDb } = await postgresClient();
    // `messages` here holds only the prior conversation (the current `prompt`
    // is passed separately to generateText, not appended to `messages`), so a
    // placeholder stands in for it as the last element — previousUserTexts()
    // drops "the last message" under the assumption that it is the current
    // turn, and without the placeholder it would drop the actual last prior
    // turn instead.
    const currentAsUiMessage = { id: "current", role: "user", parts: query ? [{ type: "text", text: query }] : [] } as UIMessage;
    // A public link recalls PUBLIC memories only, whoever is signed in: the
    // surface is a guest surface, and a guest's recall is public-only
    // (recall-collector.ts). Without this a signed-in visitor's private
    // memories fed answers on a link meant for guests.
    const recallUser = isPublicSurface(req) ? undefined : user;
    const memoryRecall = await recallMemories({ agent, contexts, query, user: recallUser, db: memoryDb, previousUserTurns: previousUserTexts([...messages, currentAsUiMessage]) });
    const memoryContext = memoryRecall.promptBlock;
    const memoryItems = memoryRecall.memoryItems;

    const personalizationInformation =
        exuluConfig?.privacy?.systemPromptPersonalization !== false
            ? `
                  ${user?.firstname ? `The users first name is "${user.firstname}"` : ""}
                  ${user?.lastname ? `The users last name is "${user.lastname}"` : ""}
                  ${user?.email ? `The users email is "${user.email}"` : ""}
          `
            : "";

    const genericContext = `IMPORTANT general information:
                  ${personalizationInformation}
                  The current date is "${new Date().toLocaleDateString()}" and the current time is "${new Date().toLocaleTimeString()}". 
                  If the user does not explicitly provide the current date, for examle when saying ' this weekend', you should assume 
                  they are talking with the current date in mind as a reference.`;

    let system =
        instructions ||
        "You are a helpful assistant. When you use a tool to answer a question do not explicitly comment on the result of the tool call unless the user has explicitly you to do something with the result.";

    if (user?.personal_system_prompt?.trim()) {
        system += "\n\nUser preferences:\n" + user.personal_system_prompt.trim();
    }

    system += "\n\n" + genericContext;

    if (memoryContext) {
        system += "\n\n" + memoryContext;
    }

    // Skill authoring: the hint that keeps skill proposals to complex,
    // recurring, multi-step work (never a single question or correction).
    if (parseSkillAuthorConfig(agent?.tools as any).enabled) {
        system += "\n\n" + SKILL_AUTHOR_PROMPT;
    }

    // Convert BEFORE deciding citation instructions: convert injects tools
    // (project-scoped agentic search, memory, session items) into currentTools,
    // and the citation gate must see them (design spec §7.1).
    // Nobody can answer an approval card in this path (channel message, non-streaming API,
    // agent called as a tool): the page reader refuses a new address in words instead.
    const tools = refuseNewAddressesWithoutAsking(await convertExuluToolsToAiSdkTools(
        currentTools,
        currentSkills,
        approvedTools,
        allExuluTools,
        toolConfigs,
        contexts,
        user,
        exuluConfig,
        session,
        req,
        project,
        sessionItems,
        model,
        agent,
        memoryItems,
        contextWindow,
        disabledTools,
        sessionOwnerId,
        undefined,
        undefined,
        undefined, // routineHandleFactory: the sync path is never part of a routine run
        resolvedProject,
        undefined,
        undefined,
        sidekickContext,
    ));

    const artifactPrompt = artifactUiPrompt(tools);
    if (artifactPrompt) system += "\n\n" + artifactPrompt;

    // The retrieval budget matches tool calls by their REGISTERED key
    // (sanitized name of the post-conversion entry) — resolve after convert.
    const agenticEntry = currentTools?.find((t) => t.id === "agentic_context_search");
    const agenticToolKey = agenticEntry ? sanitizeToolName(agenticEntry.name) : undefined;
    const retrievalGuard = retrievalBudgetGuard(
        resolveRetrievalCallBudget(toolConfigs),
        agenticToolKey,
        Object.keys(tools),
    );
    const turnBudget = resolveTurnStepBudget(maxStepCount, agent);

    const includesContextSearchTool = currentTools?.some(
        (tool) =>
            tool.name.toLowerCase().includes("context_search") ||
            tool.id.includes("context_search") ||
            tool.type === "context",
    );

    const includesWebSearchTool = currentTools?.some(
        (tool) =>
            tool.name.toLowerCase().includes("web_search") ||
            tool.id.includes("web_search") ||
            tool.type === "web_search",
    );

    console.log("[EXULU] Current tools: " + currentTools?.map((tool) => tool.name).join("\n"));
    console.log("[EXULU] Includes context search tool: " + includesContextSearchTool);

    if (includesContextSearchTool && shouldShowSourcesToUser(toolConfigs, user)) {
        system +=
            "\n\n" +
            `

              When you use a context search tool, you will include references to the items
              retrieved from the tool call result inline in the response using this exact JSON format
              (all on one line, no line breaks):
              {item_name: <item_name>, item_id: <item_id>, context: <context_id>, chunk_id: <chunk_id>, chunk_index: <chunk_index>}

              IMPORTANT formatting rules:
              - Do NOT reference just chunks like "Looking at chunk_index 5 and chunk_index 0 from the search result", always use the JSON format above.
              - Use the exact format shown above, all on ONE line
              - Do NOT use quotes around field names or values
              - Use the context ID from the tool result
              - Include the file/item name, not the full path
              - Separate multiple citations with spaces

              Example: {item_name: document.pdf, item_id: abc123, context: my-context-id, chunk_id: chunk_456, chunk_index: 0}

              The citations will be rendered as interactive badges in the UI.
              `;
    }

    if (includesWebSearchTool) {
        system +=
            "\n\n" +
            `
              When you use a web search tool, you will include references to the results of the tool call result inline in the response using this exact JSON format
              (all on one line, no line breaks):
              {url: <url>, title: <title>, snippet: <snippet>}

              IMPORTANT formatting rules:
              - Use the exact format shown above, all on ONE line
              - Do NOT use quotes around field names or values
              - Separate multiple results with spaces

              Example: {url: https://www.google.com, title: Google, snippet: The result of the web search.}
              `;
    }

    // Session files: any files the user uploads via the chat side panel land
    // in the working directory at their original filename, alongside files
    // produced by your own writeFile / bash artifact mirroring. Mentioning
    // this unconditionally so the agent always knows to look at the working
    // directory before saying "I can't see any file".
    system += "\n\n" + `
        Session files:
        The user can upload files to this session through a side panel in the chat UI. Any such
        file appears in your working directory by its original filename — list them with \`ls\` or
        read them with the readFile tool. Files you produce yourself (via writeFile or via shell
        commands like \`node create_doc.js\`) live in the same place. ${sessionFilesScopeSentence(resolvedProject, canRegisterSaveToProject({ sessionID: session, exuluConfig, project: resolvedProject, req, user, disabled: disabledTools }))}
      `
    if (session) {
        const listing = await loadSessionFileListing({
            sessionID: session,
            ownerId: sessionOwnerId ?? user?.id ?? "api",
            exuluConfig,
            lastTurnAt,
            project: resolvedProject,
        });
        if (listing) system += "\n\n" + listing;
    }
    if (canRegisterCreateProject({ sessionID: session, exuluConfig, agentTools: agent?.tools, project: resolvedProject, sessionProjectId: project, ownerId: sessionOwnerId, routineRun: false, req, user, disabled: disabledTools })) {
        system += "\n\n" + CREATE_PROJECT_PROMPT;
    }

    system += "\n\n" + `When a tool execution is not approved by the user, do not retry it unless explicitly asked by the user. ' +
    'Inform the user that the action was not performed.`

    const credentialGuardrail = credentialGuardrailBlock(currentTools);
    if (credentialGuardrail) {
        system += "\n\n" + credentialGuardrail;
    }

    // Last on purpose: the answer language is stated as the closing lines of
    // the prompt, after everything that is written in the agent's own language.
    const answerLanguage = responseLanguageInstruction({
        agent,
        current: query,
        previousUserTexts: previousUserTexts([...messages, currentAsUiMessage]),
    });
    if (answerLanguage) system += "\n\n" + answerLanguage;

    if (prompt) {
        let result: { object?: any; text?: string } = { object: null, text: "" };
        let inputTokens: number = 0;
        let outputTokens: number = 0;
        console.log(
            "[EXULU] Generating text",
            "with prompt: " + prompt?.slice(0, 100) + "...",
        );

        const output = await generateText({
            temperature: 0, // TODO Make this configurable
            model: model,
            system,
            prompt: prompt,
            maxRetries: 2,
            tools: tools,
            // Stop after the image_generation tool fires — the widget IS the
            // assistant's response, no follow-up text turn is wanted (same
            // reasoning as question_ask: the UI artifact is the message).
            prepareStep: composePrepareSteps(contextGuard(contextWindow), memoryRecallStep(memoryRecall), retrievalGuard, finalAnswerGuard(turnBudget), imageAttachmentGuard(session)) as never,
            stopWhen: [stepCountIs(turnBudget), hasToolCall("image_generation")]
        });
        console.log("[EXULU] Output: " + JSON.stringify(output, null, 2));
        const {
            text,
            totalUsage,
        } = output;
        result.text = text;
        inputTokens = totalUsage?.inputTokens || 0;
        outputTokens = totalUsage?.outputTokens || 0;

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
                ...(inputTokens
                    ? [
                        updateStatistic({
                            name: "inputTokens",
                            label: statistics.label,
                            type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
                            trigger: statistics.trigger,
                            count: inputTokens,
                        }),
                    ]
                    : []),
                ...(outputTokens
                    ? [
                        updateStatistic({
                            name: "outputTokens",
                            label: statistics.label,
                            type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
                            trigger: statistics.trigger,
                            count: outputTokens,
                        }),
                    ]
                    : []),
            ]);
        }

        if (onTokenUsage) {
            await onTokenUsage({ inputTokens, outputTokens });
        }

        // Usage tracking (memory usage spec §2.2): one row per recalled
        // memory per answer, guests included. Never affects the answer.
        if (agent && agent.memory) {
            await recordMemoryUsage({
                db: memoryDb,
                recall: memoryRecall.collector,
                contextId: agent.memory,
                agentId: agent.id,
                session: session ?? null,
                messageId: output.response?.id ?? randomUUID(),
                userId: user?.id ?? null,
            });
        }

        return result.text || result.object;
    }
    if (messages) {
        console.log(
            "[EXULU] Generating text",
            "with messages: " + messages.length,
        );
        const { text, totalUsage, response } = await generateText({
            temperature: 0, // TODO Make this configurable
            model: model, // Should be a LanguageModelV1
            system,
            // tools: applies each tool's toModelOutput to historical tool results;
            // sanitize: guarantees auth payloads never reach the model regardless
            // of part encoding (spec 2026-07-22 §1.2).
            // ignoreIncompleteToolCalls keeps persisted preliminary tool parts (e.g. a read aborted mid-way) out of model messages.
            messages: await convertToModelMessages(sanitizeAuthPayloadsInUiMessages(messages), {
                ignoreIncompleteToolCalls: true,
                tools,
            }),
            maxRetries: 2,
            tools: tools,
            prepareStep: composePrepareSteps(contextGuard(contextWindow), memoryRecallStep(memoryRecall), retrievalGuard, finalAnswerGuard(turnBudget), imageAttachmentGuard(session)) as never,
            stopWhen: [stepCountIs(turnBudget), hasToolCall("image_generation")],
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
                ...(totalUsage?.inputTokens
                    ? [
                        updateStatistic({
                            name: "inputTokens",
                            label: statistics.label,
                            type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
                            trigger: statistics.trigger,
                            count: totalUsage?.inputTokens,
                            user: user?.id,
                            role: user?.role?.id,
                        }),
                    ]
                    : []),
                ...(totalUsage?.outputTokens
                    ? [
                        updateStatistic({
                            name: "outputTokens",
                            label: statistics.label,
                            type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
                            trigger: statistics.trigger,
                            count: totalUsage?.outputTokens,
                        }),
                    ]
                    : []),
            ]);
        }

        if (onTokenUsage) {
            await onTokenUsage({
                inputTokens: totalUsage?.inputTokens || 0,
                outputTokens: totalUsage?.outputTokens || 0,
            });
        }

        // Usage tracking (memory usage spec §2.2): one row per recalled
        // memory per answer, guests included. Never affects the answer.
        if (agent && agent.memory) {
            await recordMemoryUsage({
                db: memoryDb,
                recall: memoryRecall.collector,
                contextId: agent.memory,
                agentId: agent.id,
                session: session ?? null,
                messageId: response?.id ?? randomUUID(),
                userId: user?.id ?? null,
            });
        }

        return text;
    }
    return "";
};


export const generateStream = async ({
    user,
    session,
    agent,
    message,
    previousMessages,
    currentTools,
    currentSkills,
    approvedTools,
    allExuluTools,
    toolConfigs,
    languageModel,
    contexts,
    exuluConfig,
    instructions,
    req,
    maxStepCount,
    contextWindow,
    disabledTools,
    routineRun,
    modelProvider,
    modelUpstream,
    optimization = OPTIMIZATION_OFF,
    sidekickContext,
    changingActions,
    canAnswerCards = false,
}: {
    user?: User;
    session?: string;
    agent?: ExuluAgent;
    maxStepCount?: number;
    message?: UIMessage;
    previousMessages?: UIMessage[];
    currentTools?: ExuluTool[];
    currentSkills?: ExuluSkill[];
    approvedTools?: string[];
    allExuluTools?: ExuluTool[];
    toolConfigs?: ExuluAgentToolConfig[];
    languageModel: LanguageModel;
    contexts?: ExuluContext[] | undefined;
    exuluConfig?: ExuluConfig;
    instructions?: string;
    req?: Request;
    contextWindow?: number;
    disabledTools?: string[];
    /**
     * Set by the routine worker: the job_results row of the run this turn
     * belongs to. A chat turn on a run session leaves it unset — the run is
     * then resolved from the session metadata (routines/routine-handle.ts).
     */
    routineRun?: { jobResultId: string };
    /** LiteLLM's provider of the model (catalog `provider`); tells cache-markers.ts a Claude model behind a neutral name. */
    modelProvider?: string;
    /** The catalog entry's upstream model name; tells a Bedrock/Vertex-hosted Claude from a router alias. */
    modelUpstream?: string;
    /** The turn's resolved session optimization (chat route only); defaults to off. */
    optimization?: ResolvedOptimization;
    /** Sidekick turns only: where the user is in the app. */
    sidekickContext?: SidekickContext;
    /**
     * Who may let a skill request action that changes data run this turn (ChangingActions
     * in skill-actions/tool.ts). Chosen by the caller: the streaming chat route and a
     * queued routine run that respects approvals pass "ask", a routine set to approve its
     * tools automatically passes "auto"; anything not passed is "refuse".
     */
    changingActions?: ChangingActions;
    /**
     * A person is looking at this turn and can press a Connect button: set by the interactive
     * chat route only. Worker runs (evals, routines) leave it unset (false), so a connector tool
     * without a connection refuses in words instead of pointing at a card nobody sees.
     */
    canAnswerCards?: boolean;
}): Promise<{
    stream: ReturnType<typeof streamText>;
    originalMessages: UIMessage[];
    previousMessages: UIMessage[];
    recall?: RecallCollector;
    ledger?: TurnLedger;
}> => {

    if (!message) {
        console.error("[EXULU] Message is required for streaming.");
        throw new Error("Message is required for streaming.");
    }

    let messages: UIMessage[] = [];
    let previousMessagesContent: UIMessage[] = previousMessages || [];
    // load the previous messages from the server:
    let project: string | undefined;
    let sessionItems: string[] | undefined;
    let sessionOwnerId: number | string | undefined;
    let sessionMetadata: unknown;
    let lastTurnAt: Date | undefined;
    // Access-checked project of this turn (null = none/detached/deleted/no access). Resolved
    // once and shared by the sandbox, the document tools and the prompt.
    let resolvedProject: ResolvedSessionProject | null = null;
    if (session) {
        const sessionData = await getSession({ sessionID: session });
        project = sessionData.project;
        sessionItems = sessionData.session_items;
        sessionOwnerId = sessionData.user ?? undefined;
        sessionMetadata = sessionData.metadata;
        resolvedProject = await resolveSessionProject({
            projectId: project,
            ownerId: sessionOwnerId ?? user?.id,
            owner: user,
            speaker: user,
        });

        console.log("[EXULU] loading previous messages from session: " + session);
        const previousMessages = await getAgentMessages({
            session,
            user: user?.id,
            // Run sessions (metadata.job_result_id) mix the run identity's
            // messages with the approving admin's turns — load them all so the
            // approval card resolves against the full transcript (spec §5.5).
            includeAllUsers: isRunSessionMetadata(sessionData.metadata),
        });
        previousMessagesContent = previousMessages.map((message) => JSON.parse(message.content));
        lastTurnAt = lastMessageTime(previousMessages);
    }

    const model = languageModel;
    const ledger = createTurnLedger();

    // validate messages
    messages = await validateUIMessages({
        // append the new message to the previous messages:
        messages: dropEmptyMessages([...previousMessagesContent, message]),
    });

    const query = message.parts?.[0]?.type === "text" ? message.parts[0].text : undefined;

    // Non-blocking: generate and persist a privacy-safe task description for the dashboard.
    // With a utility model set by the optimization, the label runs on it and a successful call counts
    // as one moved call; a utility model that fails at call time falls back to the turn's model.
    if (session && query && sessionTaskLabelEnabled()) {
        resolveUtilityModel<LanguageModel>({
            modelId: utilityModelId(optimization),
            fallback: model,
            resolve: async (modelId) => {
                const resolved = await resolveModel({ modelId, user, agent, rbacBypass: true });
                if (!resolved.languageModel) throw new Error("the model has no language model");
                return resolved.languageModel;
            },
        })
            .then(({ model: candidate, moved }) =>
                setSessionCurrentTask({
                    session,
                    userMessage: query,
                    model: moved ? withUtilityFallback({ utility: candidate, fallback: model, onMoved: () => ledger.addCalls(1) }) : model,
                }),
            )
            .catch(() => { });
    }

    const { db: memoryDb } = await postgresClient();
    // `messages` here already contains the history plus the current message
    // as its last element (validated a few lines above), so
    // previousUserTexts() correctly excludes only the current turn.
    // A public link recalls PUBLIC memories only, whoever is signed in: the
    // surface is a guest surface, and a guest's recall is public-only
    // (recall-collector.ts). Without this a signed-in visitor's private
    // memories fed answers on a link meant for guests.
    const recallUser = isPublicSurface(req) ? undefined : user;
    const memoryRecall = await recallMemories({ agent, contexts, query, user: recallUser, db: memoryDb, previousUserTurns: previousUserTexts(messages) });
    const memoryContext = memoryRecall.promptBlock;
    const memoryItems = memoryRecall.memoryItems;

    // filter out messages with duplicate ids
    // If we encounter a duplicate message ID, we take the last
    // message with that ID, this happens for example when in the history
    // there is a message with state "approval-requested", and the frontend
    // then sends the same message id but with state updated to "approval-responded".
    messages = messages.filter(
        (message, index, self) => index === self.findLastIndex((t) => t.id === message.id),
    );

    // Tool calls still waiting for an approval response (the user sent a new
    // message instead of accepting/declining) would make the AI SDK throw
    // "Tool result is missing for tool call". Auto-decline them and persist
    // the rewritten messages so the UI stops showing the stale prompt.
    const { messages: reconciledMessages, declined } = autoDeclineStaleApprovals(messages);
    messages = reconciledMessages;
    if (declined.length && session && user) {
        await saveChat({ session, user: user.id, messages: declined });
    }

    // Process file parts to convert them to OpenAI Responses API compatible format
    // which mostly means converting file parts to text parts unless they are images.

    messages = await processFilePartsInMessages(messages, {
        contextWindow,
        sessionID: session,
        user,
        sessionOwnerId,
        exuluConfig,
    });

    // Keep the chronological view for occupancy accounting; the model view
    // collapses everything a compaction checkpoint covers.
    const chronologicalMessages = messages;

    // Pre-flight budget gate (spec §3): never send a prompt past 95% of the
    // usable window — fail fast with the structured compaction-required error.
    const contextBudget = deriveContextBudget(contextWindow);
    const occupancy = contextOccupancy(chronologicalMessages);
    if (occupancy >= contextBudget.blockThreshold) {
        console.warn(
            `[EXULU] Blocking request: occupancy ${occupancy} >= blockThreshold ${contextBudget.blockThreshold} (window ${contextBudget.contextWindow}).`,
        );
        throw new ContextCompactionRequiredError(occupancy, contextBudget);
    }

    messages = sliceHistoryAtCheckpoint(chronologicalMessages);

    // The system prompt holds only what is stable across the turns of a session
    // (system-prompt.ts); the clock, the memory recall, the session-file listing
    // and the answer-language line go into the turn context block stored on the
    // user message (turn-context.ts), so the prompt prefix stays cacheable.

    // Citation gate is evaluated AFTER convert (below), once convert has had
    // a chance to inject project-scoped tools into currentTools (spec §7.1).

    // Read once for the converter (the run_skill_action tool) and the skills block below.
    const turnRequestActions = await loadTurnRequestActions(
        currentSkills,
        exuluConfig,
        disabledTools?.includes(RUN_SKILL_ACTION_TOOL_ID) ?? false,
    );

    const sessionFilesIntro = buildSessionFilesIntro(
        sessionFilesScopeSentence(resolvedProject, canRegisterSaveToProject({ sessionID: session, exuluConfig, project: resolvedProject, req, user, disabled: disabledTools })),
    );
    let listing: string | undefined;
    if (session) {
        listing = await loadSessionFileListing({
            sessionID: session,
            ownerId: sessionOwnerId ?? user?.id ?? "api",
            exuluConfig,
            lastTurnAt,
            project: resolvedProject,
        });
    }
    // One decision for the converter's registration and the prompt sentence.
    const inRoutineRun = Boolean(routineRun) || isRunSessionMetadata(sessionMetadata);
    const createProjectPrompt = canRegisterCreateProject({ sessionID: session, exuluConfig, agentTools: agent?.tools, project: resolvedProject, sessionProjectId: project, ownerId: sessionOwnerId, routineRun: inRoutineRun, req, user, disabled: disabledTools })
        ? CREATE_PROJECT_PROMPT
        : undefined;

    const credentialGuardrail = credentialGuardrailBlock(currentTools) ?? undefined;

    console.log("[EXULU] Tools", currentTools?.map(x => x.name));
    console.log("[EXULU] Skills", currentSkills?.map(x => x.name));

    const memoryDecisions = collectMemoryDecisions(messages);
    const skillDecisions = collectSkillDecisions(messages);
    const integrationReviews = collectIntegrationReviews(messages);
    // The `routine` object tools receive when this turn is part of a routine
    // run — the worker's run, or a person continuing that run's session.
    const routineHandleFactory =
        routineRun || session
            ? await resolveRoutineHandleFactory((await postgresClient()).db, {
                  sessionId: session,
                  sessionMetadata,
                  jobResultId: routineRun?.jobResultId,
                  actingUser: user?.id,
              })
            : undefined;

    const tools = await convertExuluToolsToAiSdkTools(
        currentTools,
        currentSkills,
        approvedTools,
        allExuluTools,
        toolConfigs,
        contexts,
        user,
        exuluConfig,
        session,
        req,
        project,
        sessionItems,
        model,
        agent,
        memoryItems,
        contextWindow,
        disabledTools,
        sessionOwnerId,
        memoryDecisions,
        skillDecisions,
        routineHandleFactory,
        resolvedProject,
        inRoutineRun,
        {
            onRetrievalSaved: (n, toolCallId) => ledger.addResident("slim_search_output", n, toolCallId),
            onRetrievalCapped: (n, toolCallId) => ledger.addResident("search_result_cap", n, toolCallId),
            utilityModelId: utilityModelId(optimization),
            onUtilityCalls: (n) => ledger.addCalls(n),
            retrievalCapTokens: optimization.enabled && optimization.measures.search_result_cap_enabled ? optimization.measures.search_result_cap_tokens : undefined,
        },
        sidekickContext,
        changingActions,
        turnRequestActions.actions,
        integrationReviews,
        // Only the interactive chat route shows a Connect button; worker runs and generateSync pass false.
        canAnswerCards === true,
    )
    console.log("[EXULU] Converted tools", Object.keys(tools));

    // Decided after convert: only then is it known whether the agent has file tools
    // (a sandbox) and whether run_skill_action was registered.
    const skillsBlock = skillsBlockFor({
        skills: currentSkills ?? [],
        hasFileTools: agentHasFileTools(tools),
        requestActions: RUN_SKILL_ACTION_TOOL_ID in tools ? turnRequestActions.actions : {},
        actionsUnavailable: turnRequestActions.unreadable.length > 0,
        // The same mode the converter gave run_skill_action, so the prompt says what it does.
        changingActions: effectiveChangingActions(changingActions, req as any, user),
    });

    // Citation gate: evaluated AFTER convert so injected tools are visible.
    const includesContextSearchTool = currentTools?.some(
        (tool) =>
            tool.name.toLowerCase().includes("context_search") ||
            tool.id.includes("context_search") ||
            tool.type === "context",
    );
    const includesWebSearchTool = currentTools?.some(
        (tool) =>
            tool.name.toLowerCase().includes("web_search") ||
            tool.id.includes("web_search") ||
            tool.type === "web_search",
    );
    console.log("[EXULU] Current tools: " + currentTools?.map((tool) => tool.name).join("\n"));
    console.log("[EXULU] Includes context search tool: " + includesContextSearchTool);
    console.log("[EXULU] Includes web search tool: " + includesWebSearchTool);

    const system = buildSystemPrompt({
        instructions,
        personalPrompt: user?.personal_system_prompt,
        artifactUi: artifactUiPrompt(tools),
        skillsBlock,
        sessionFilesIntro,
        createProjectPrompt,
        approvalGuardrail: APPROVAL_GUARDRAIL,
        credentialGuardrail,
        contextCitationBlock: includesContextSearchTool && shouldShowSourcesToUser(toolConfigs, user) ? CONTEXT_CITATION_BLOCK : undefined,
        webCitationBlock: includesWebSearchTool ? WEB_CITATION_BLOCK : undefined,
    });

    // Last on purpose: the answer language closes the turn context block,
    // after everything that is written in the agent's own language.
    const answerLanguage = responseLanguageInstruction({
        agent,
        current: query,
        previousUserTexts: previousUserTexts(messages),
    });
    // Stored on the newest user message, which is returned as originalMessages
    // and persisted by the chat route's saveChat; later turns replay it as stored.
    messages = attachTurnContext(
        messages,
        buildTurnContext({ now: new Date(), memoryContext, fileListing: listing, answerLanguage }),
    );

    const agenticEntry = currentTools?.find((t) => t.id === "agentic_context_search");
    const agenticToolKey = agenticEntry ? sanitizeToolName(agenticEntry.name) : undefined;
    const retrievalGuard = retrievalBudgetGuard(
        resolveRetrievalCallBudget(toolConfigs),
        agenticToolKey,
        Object.keys(tools),
    );
    const turnBudget = resolveTurnStepBudget(maxStepCount, agent);

    ledger.setSizes({ systemTokens: estimateTokens(system), toolTokens: estimateToolTokens(tools) });

    // Claude models cache only up to explicit breakpoints: one on the system prompt, one on
    // the last message of each step (cache-markers.ts). Every other model gets the request as before.
    const cacheTarget = { modelId: typeof model === "string" ? model : model.modelId, provider: modelProvider, upstreamModel: modelUpstream };

    // The history as the model sees it. Converted once per turn, so every step starts from the same
    // messages (a prepare step would see the user messages other steps inject). The UI messages stay whole.
    let modelMessages = await convertToModelMessages(sanitizeAuthPayloadsInUiMessages(withTurnContext(messages)), {
        ignoreIncompleteToolCalls: true,
        tools,
    });
    if (optimization.enabled && optimization.measures.old_tool_outputs_enabled) {
        try {
            const collapsed = collapseOldToolOutputs(modelMessages, { keepTurns: optimization.measures.old_tool_outputs_turns });
            modelMessages = collapsed.messages;
            ledger.addResident("old_tool_outputs", tokensForChars(collapsed.savedChars), "collapse");
        } catch (err) {
            console.error("[EXULU] old tool output shortening failed", err);
        }
    }

    const result = streamText({
        temperature: 0, // TODO Make this configurable
        model: model, // Should be a LanguageModelV1
        // tools: applies each tool's toModelOutput to historical tool results;
        // sanitize: guarantees auth payloads never reach the model regardless
        // of part encoding (spec 2026-07-22 §1.2).
        // ignoreIncompleteToolCalls keeps persisted preliminary tool parts (e.g. a read aborted mid-way) out of model messages.
        messages: modelMessages,
        // PrepareStep could be used here to set the model
        // for the first step or change other parameters.
        system: systemForModel(system, cacheTarget),
        maxRetries: 2,
        // OpenAI reasoning summaries + the agent's optional thinking budget
        // (agents.reasoning_effort → LiteLLM reasoning_effort).
        providerOptions: resolveProviderOptions(agent),
        tools: tools,
        // Log only — throwing here crashed the process (see stream-error.ts).
        onError: onChatStreamError,
        // todo allow configuring the step budget per skill
        // With the dedupe measure the step runs after contextGuard, so a result the guard collapsed is not a
        // target of a reference; ledgerStep only counts steps and does not depend on its place.
        // cacheMarkerStep last: it marks the step's final last message, after every other step ran.
        prepareStep: composePrepareSteps(...(optimization.enabled && optimization.measures.dedupe_search_hits ? [contextGuard(contextWindow), dedupeSearchHitsStep(ledger), ledgerStep(ledger)] : [ledgerStep(ledger), contextGuard(contextWindow)]), memoryRecallStep(memoryRecall), retrievalGuard, finalAnswerGuard(turnBudget), imageAttachmentGuard(session), cacheMarkerStep(cacheTarget)) as never,
        stopWhen: [stepCountIs(turnBudget), hasToolCall("image_generation")],
    });

    return {
        stream: result,
        originalMessages: messages,
        previousMessages: previousMessagesContent,
        recall: memoryRecall.collector,
        ledger,
    };
};
