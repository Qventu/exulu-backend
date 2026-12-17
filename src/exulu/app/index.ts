import { projectionOptions, runProjectionJob, type ProjectionOptions } from "../projection/maintenance";
import { createProjectionEvents } from "../projection/events";
import { ContextRegistry } from "../managed-contexts";
import { type Express } from "express";
import { createExpressRoutes } from "@SRC/exulu/routes.ts";
import { ExuluMCP } from "@SRC/mcp/index.ts";
import express from "express";
import { trace, type Tracer } from "@opentelemetry/api";
import createLogger from "@SRC/exulu/logger.ts";
import { postgresClient } from "@SRC/postgres/client.ts";
import winston, { type transport } from "winston";
import util from "util";
import { redisServer } from "@EE/queues/server.ts";
import { getDefaultEvals } from "@SRC/templates/evals/index.ts";
import { queues as ExuluQueues, global_queues } from "@EE/queues/queues";
import { registerImportQueue } from "@EE/queues/import-queue";
import { registerChannelQueue } from "@SRC/exulu/channels/queue";
import { todoTools } from "@SRC/templates/tools/todo/todo.ts";
import { questionTools } from "@SRC/templates/tools/question/question.ts";
import { perplexityTools } from "@SRC/templates/tools/perplexity.ts";
import { readWebPageTools } from "@SRC/templates/tools/read-web-page.ts";
import { emailTool } from "@SRC/templates/tools/email.ts";
import { createImageGenerationWidgetTool } from "@SRC/templates/tools/image-generation.ts";
import { parseImageGenerationModels } from "@SRC/exulu/litellm/parse-image-models.ts";
import { resolve } from "node:path";
import { isValidPostgresName } from "@SRC/validators/postgres-name.ts";
import type { DocumentProcessorConfig } from "@EE/python/documents/processing/doc_processor.ts";
import { validateAttachmentsConfig } from "../attachment-text";
import type { ExuluEval } from "../evals";
import type { ExuluQueueConfig } from "@EXULU_TYPES/queue-config";
import { getTableName, type ExuluContext, type ExuluContextSource } from "../context";
import type { ExuluTool } from "../tool";
import type { ExuluAgent } from "@EXULU_TYPES/models/agent";
import { exuluApp } from "./singleton";
import { RBACResolver } from "../../../ee/rbac-resolver.ts";
import { checkLicense } from "@EE/entitlements.ts";
import { isSidekickLicensed } from "@EE/sidekick/access";
import { buildSidekickAgent } from "@EE/sidekick/agent";
import { fileUploadsConfigured } from "@SRC/utils/file-uploads-configured";
import { createWorkers } from "@EE/workers.ts";
import { reportSystemDependencies } from "@SRC/exulu/system-dependencies.ts";
import {
  isLiteLLMEnabled,
  setLiteLLMPackageRoot,
  startLiteLLMSupervisor,
  enableLiteLLMClientMode,
} from "@SRC/exulu/litellm/supervisor.ts";
import { getPackageRoot } from "@SRC/utils/python-setup.ts";
import { builtInContexts } from "@SRC/templates/contexts";
import { transcriptionClient } from "@SRC/exulu/transcription/client.ts";
import { startTranscriptionPollingLoop } from "@SRC/exulu/transcription/polling-loop.ts";
import { liveRecordingEnabled } from "@SRC/exulu/transcription/live-recording";
import { logRecallStartup, recallEnabled } from "@SRC/exulu/recall/env.ts";
import { startDerivedSweep } from "@SRC/exulu/document-cache/sweep.ts";
import { startRecallReconcileLoop } from "@SRC/exulu/recall/reconcile-loop.ts";
import type { AuditConfig } from "../audit/config";
import { initAudit, getAuditLogger, type AuditLogger } from "../audit/logger";
import { computeBuiltinToolIds } from "./audit-wiring-helpers";
import { skillEnvStartupWarning } from "../skill-env/startup-warning";

const isDev = process.env.NODE_ENV !== "production";

// Custom format to limit log output to 50 lines
const lineLimitFormat = winston.format((info) => {
  if (typeof info.message === 'string') {
    const lines = info.message.split('\n');
    if (lines.length > 50) {
      const truncatedLines = lines.slice(0, 50);
      truncatedLines.push(`... (${lines.length - 50} more lines omitted)`);
      info.message = truncatedLines.join('\n');
    }
  }
  return info;
});

const consoleTransport = new winston.transports.Console({
  format: isDev
    ? winston.format.combine(
      lineLimitFormat(),
      winston.format.colorize(),
      winston.format.timestamp({ format: "HH:mm:ss" }),
      winston.format.printf(({ timestamp, level, message }) => {
        return `${timestamp as string} [${level as string}] ${message as string}`;
      }),
    )
    : winston.format.combine(
      lineLimitFormat(),
      winston.format.json(),
    ),
});

// Monkey-patch console to use Winston with metadata support
const formatArg = (arg: any) =>
  typeof arg === "object" ? util.inspect(arg, { depth: null, colors: isDev }) : String(arg);

const createLogMethod = (logger: winston.Logger, logLevel: "info" | "warn" | "error" | "debug") => {
  return (...args: any[]) => {
    // Check if last argument is metadata object with id
    const lastArg = args[args.length - 1];
    let metadata: any = undefined;
    let messageArgs = args;

    if (lastArg && typeof lastArg === "object" && lastArg.__logMetadata === true) {
      metadata = lastArg;
      messageArgs = args.slice(0, -1);
    }

    const message = messageArgs.map(formatArg).join(" ");
    logger[logLevel](message, metadata);
  };
};

export type ExuluConfig = {
  /** Automatically maintain semantic maps for registered knowledge and memory contexts. */
  projections?: ProjectionOptions;
  telemetry?: {
    enabled: boolean;
  };
  logger?: {
    winston: {
      transports: transport[];
    };
  };
  workers: {
    enabled: boolean;
    logger?: {
      winston: {
        transports: transport[];
      };
    };
    telemetry?: {
      enabled: boolean;
    };
  };
  MCP: {
    enabled: boolean;
  };
  fileUploads?: {
    s3region: string;
    s3key: string;
    s3secret: string;
    s3Bucket: string;
    s3endpoint?: string;
    s3prefix?: string;
  };
  privacy?: {
    systemPromptPersonalization?: boolean;
  };
  /**
   * Documents the model receives inline — chat uploads, routine mail
   * attachments and parse_document. With `documentProcessor` set, the same
   * OCR + VLM engine the knowledge bases use (ExuluDocumentProcessor) extracts
   * the pages, so scans and images inside PDFs are read too; without it only
   * the text layer is read (officeparser). Enterprise licence required for
   * the processor; it falls back to the text layer when unavailable. PDFs
   * over EXULU_ATTACHMENT_MAX_PAGES pages (default 50) are refused with a
   * notice instead of being read while the request waits.
   */
  attachments?: {
    documentProcessor?: DocumentProcessorConfig;
  };
  /**
   * Audit logging. When enabled, structured audit events (starting with one
   * per tool call) are batched to S3 as NDJSON with configurable retention.
   * Off by default. See docs/superpowers/specs/2026-07-28-tool-call-audit-layer-design.md.
   */
  audit?: AuditConfig;
  /**
   * When true, ExuluApp.create() throws if any required system binary
   * (pandoc / soffice / pdftoppm — needed by built-in skills like docx) is
   * missing. When false or unset, the missing deps are logged as a warning
   * and the app continues to start; skills that need the binary will fail
   * at use time instead. Recommended `true` in production deployments.
   */
  requireSystemDependencies?: boolean;
  /** The built-in Sidekick (licence key `sidekick`). */
  sidekick?: {
    /** Preselected for a new Sidekick session; without it the user must choose a model. */
    recommendedModel?: string;
    /**
     * The NAME of the vault variable holding the Perplexity API key for the
     * Sidekick's web search. Without it the Sidekick has no web search.
     */
    internetSearchVariable?: string;
  };
};

export class ExuluApp {
  private _agents: ExuluAgent[] = [];
  private _config?: ExuluConfig;
  private _evals: ExuluEval[] = [];
  private _queues: ExuluQueueConfig[] = [];
  public onChunksChanged?: (contextId: string) => Promise<void>;
  private registry = new ContextRegistry([]);
  private _tools: ExuluTool[] = [];
  private _expressApp: Express | null = null;
  private _audit?: AuditLogger;

  constructor() { }

  // Factory function so we can async
  // initialize the MCP server if needed.
  create = async ({
    contexts,
    config,
    agents,
    tools,
    evals,
    queues
  }: {
    // mcps
    contexts?: Record<string, ExuluContext>;
    config: ExuluConfig;
    agents?: ExuluAgent[];
    evals?: ExuluEval[];
    tools?: ExuluTool[];
    queues?: Promise<ExuluQueueConfig>[]
    // mcps?: ExuluMcpToolsClient[]
  }): Promise<ExuluApp> => {
    this._evals =
      redisServer.host?.length && redisServer.port?.length
        ? [...getDefaultEvals(), ...(evals ?? [])]
        : [];

    if (contexts && "transcriptions" in contexts) {
      console.warn(
        "[EXULU] User-defined 'transcriptions' context overridden by built-in. " +
        "Rename your context to avoid the collision.",
      );
    }
    // Spread user contexts first so built-in contexts win the merge — the
    // built-in transcriptions context is referenced by the transcription
    // feature and silently letting a consumer override it would break that
    // feature in ways that are hard to debug.
    this.registry = new ContextRegistry(Object.values({ ...contexts, ...builtInContexts }));

    this._agents = [...(agents ?? [])];
    if (isSidekickLicensed()) {
      this._agents.push(buildSidekickAgent(config));
    }

    this._config = config;

    /* let mcpTools: ExuluTool[] = [];
        if (mcps) {
            const promises = mcps.map(async (mcp) => {
                console.log('[EXULU] Loading MCP tools from: ' + mcp.name);
                const response = await mcp.tools();
                console.log('[EXULU] Adding MCP tools from: ' + mcp.name + ' tools: ' + response.map(x => x.name + " (" + x.id + ")").join(', '));
                return response;
            });
            const responses = await Promise.all(promises);
            mcpTools.push(...responses.flat());
        } */

    // A single image_generation tool — the per-model loop was replaced by
    // one unified tool that opens an in-chat widget where the user picks
    // the model, size, quality, n, optional reference images, and an
    // optional saved style. parseImageGenerationModels reads
    // config.litellm.yaml and throws on any image-model whose model_info
    // is missing the required capability declarations (sizes, qualities,
    // supports_edit, max_n), so misconfiguration fails the boot fast with
    // one actionable error message.
    const imageGenerationTools: ExuluTool[] = [];
    const s3Configured = fileUploadsConfigured(config);
    if (isLiteLLMEnabled() && s3Configured) {
      const configPath =
        process.env.LITELLM_CONFIG_PATH ??
        resolve(process.cwd(), "./config.litellm.yaml");
      const imageModels = parseImageGenerationModels(configPath);
      if (imageModels.length > 0) {
        console.log(
          `[EXULU] Registering image_generation widget tool with ${imageModels.length} model(s): ${imageModels
            .map((m) => m.model_name)
            .join(", ")}`,
        );
        imageGenerationTools.push(createImageGenerationWidgetTool(imageModels));
      }
    }

    this._tools = [
      ...(tools ?? []),
      ...todoTools,
      ...questionTools,
      ...perplexityTools,
      ...readWebPageTools,
      emailTool,
      ...imageGenerationTools,
      // Because agents are stored in the database, we add those as tools
      // at request time, not during ExuluApp initialization. We add them
      // in the grahql tools resolver.
      // ...mcpTools
    ];

    this._audit = await initAudit(config, {
      builtinToolIds: computeBuiltinToolIds({
        todoTools,
        questionTools,
        perplexityTools,
        readWebPageTools,
        emailTool,
        imageGenerationTools,
      }),
    });

    // Report-only: names the skill sandbox will still expose because they
    // look like credentials but aren't in the declared secret inventory.
    // Never strips anything — see skill-env/inventory.ts for why.
    const skillEnvWarning = skillEnvStartupWarning(process.env);
    if (skillEnvWarning) console.warn(skillEnvWarning);

    const checks: {
      name: string;
      id: string;
      type: "context" | "agent" | "tool";
    }[] = [
        ...this.contexts.map((context) => ({
          name: context.name,
          id: context.id,
          type: "context" as const,
        })),
        ...this._tools.map((tool) => ({
          name: tool.name ?? "",
          id: tool.id ?? "",
          type: "tool" as const,
        })),
      ];

    // Integrate validation into the create method
    const invalid = checks.filter((x) => !isValidPostgresName(x?.id ?? ""));
    if (invalid.length > 0) {
      console.error(
        `%c[EXULU] Invalid ID found for a context, tool, reranker or provider: ${invalid.map((x) => x.id).join(", ")}. An ID must begin with a letter (a-z) or underscore (_). Subsequent characters in a name can be letters, digits (0-9), or underscores and be a max length of 80 characters and at least 5 characters long.`,
        "color: orange; font-weight: bold; \n \n",
      );
      throw new Error(
        `Invalid ID found for a context, tool or agent: ${invalid.map((x) => x.id).join(", ")}. An ID must begin with a letter (a-z) or underscore (_). Subsequent characters in a name can be letters, digits (0-9), or underscores and be a max length of 80 characters and at least 5 characters long.`,
      );
    }

    const queueSet = new Set<ExuluQueueConfig>();

    const license = checkLicense()
    if (!license["queues"] && ExuluQueues.list.size > 0) {
      throw new Error(`[EXULU] You are not licensed to use queues but have registered the following queues: ${Array.from(ExuluQueues.list.keys()).join(", ")}. Please set your EXULU_ENTERPRISE_LICENSE env variable.`);
    }

    // Attachments through the OCR + VLM processor are opt-in and must be
    // configured completely (engine, OCR model, VLM model, licence) — an
    // incomplete config fails the boot instead of silently reading only the
    // text layer at run time. The same check also covers the document-reading
    // env settings (EXULU_DOCUMENT_CACHE_DAYS, EXULU_DOCUMENT_MAX_PAGES), so each
    // problem names the setting it is about.
    const attachmentProblems = validateAttachmentsConfig(config, license);
    if (attachmentProblems.length > 0) {
      throw new Error(`[EXULU] Invalid document reading settings:\n- ${attachmentProblems.join("\n- ")}`);
    }
    if (config?.attachments?.documentProcessor) {
      const { processor, vlm } = config.attachments.documentProcessor;
      console.log(`[EXULU] Attachments: OCR via ${processor.name}${processor.model ? ` (${processor.model})` : ""}${vlm ? `, VLM ${vlm.model} (concurrency ${vlm.concurrency})` : ", no VLM pass"}.`);
    } else {
      console.log("[EXULU] Attachments: text layer only (officeparser); set attachments.documentProcessor for OCR + VLM.");
    }

    const projections = projectionOptions(config.projections);
    if (redisServer.host?.length && redisServer.port?.length) {
      ExuluQueues.register(
        global_queues.eval_runs,
        {
          worker: 20,
          queue: 20,
        },
        1,
      );
      // Inbound email intake (email-triggered routines): registered before
      // the list is materialized below so createWorkers() binds a worker.
      // 5 min timeout covers MIME parse + attachment uploads.
      ExuluQueues.register(
        global_queues.email_intake,
        {
          worker: 2,
          queue: 5,
        },
        5,
        300,
      );
      // Server-side bulk import (CSV -> items). Parameters live in the one
      // helper the StartImport/CancelImport resolvers also use, so the two
      // registrations cannot drift (ee/queues/import-queue.ts).
      registerImportQueue();
      if (config.workers.enabled && license.queues && projections.enabled) {
        ExuluQueues.register(global_queues.projections, { worker: 1, queue: 1 }, 1, 3600);
      }
      // Inbound channel messages (WhatsApp): the webhook enqueues, a worker runs the agent.
      // Same helper as the enqueue side (channels/queue.ts), so the parameters cannot drift.
      registerChannelQueue();

      if (queues?.length) {
        // Custom provided queues
        for (const queue of queues) {
          queueSet.add(await queue);
        }
      }

      for (const queue of ExuluQueues.list.values()) {
        const config = await queue.use();
        queueSet.add(config);
      }

    }

    this._queues = [...new Set(queueSet.values())] as any;

    // Probe system binaries required by built-in skills (docx etc.). Warns by
    // default; throws when config.requireSystemDependencies is true so that
    // production deployments fail fast on a misconfigured image.
    await reportSystemDependencies({
      requireSystemDependencies: config.requireSystemDependencies !== false,
    });

    if (process.env.TRANSCRIPTION_MODEL && !isLiteLLMEnabled()) {
      console.warn(
        "[EXULU] TRANSCRIPTION_MODEL is set but EXULU_USE_LITELLM is not 'true'. " +
        "The /transcribe endpoint will return 503 until LiteLLM is enabled.",
      );
    }

    console.log(
      `[EXULU] Live recording (Transcripts page): ${liveRecordingEnabled() ? "enabled" : "disabled"} ` +
      `(EXULU_USE_LITELLM=${process.env.EXULU_USE_LITELLM ?? "unset"}, ` +
      `TRANSCRIPTION_MODEL=${process.env.TRANSCRIPTION_MODEL ? "set" : "unset"})`,
    );

    if (process.env.TTS_MODEL && !isLiteLLMEnabled()) {
      console.warn(
        "[EXULU] TTS_MODEL is set but EXULU_USE_LITELLM is not 'true'. " +
        "The /speech endpoint will return 503 until LiteLLM is enabled.",
      );
    }
    if (process.env.TTS_MODEL && !process.env.TTS_VOICE) {
      console.warn(
        "[EXULU] TTS_MODEL is set but TTS_VOICE is not. LiteLLM's router " +
        "requires a voice for /v1/audio/speech; the /speech endpoint will " +
        "return 503 until TTS_VOICE is set (e.g. 'alloy' for OpenAI tts-1).",
      );
    }

    console.log("[EXULU] App initialized.");

    this.onChunksChanged = projections.enabled
      ? createProjectionEvents(
          this._queues.find(q => q.queue.name === global_queues.projections)?.queue,
          async (id) => {
            const { db } = await postgresClient();
            return runProjectionJob(db, this.registry.contexts, id, projections);
          },
        )
      : undefined;
    exuluApp.set(this);
    // Keep database-free tooling usable. The server and worker also load
    // on startup, including deployments using pg's implicit local host.
    if (process.env.POSTGRES_DB_HOST) await this.refreshContexts();
    return this;
  };

  express = {
    init: async (): Promise<Express> => {

      if (!this._expressApp) {
        this._expressApp = express();
        await this.server.express.init();
        console.log("[EXULU] Express app initialized.");
      }

      // Spawn the LiteLLM proxy when EXULU_USE_LITELLM=true. Resolves once LiteLLM
      // is ready, or — if the config / venv is missing — logs a clear message
      // and lets Exulu keep booting (resolveModel surfaces LITELLM_NOT_READY for
      // every agent request until the operator fixes the setup and restarts).
      // No-op when EXULU_USE_LITELLM is unset.
      if (isLiteLLMEnabled()) {
        // Reuse python-setup.ts's package-root walker so this works whether
        // the file is loaded from src/exulu/app/index.ts (dev) or dist/index.js
        // (built/linked) — a naive ../../.. would land in the wrong place in
        // the latter case.
        const packageRoot = getPackageRoot();
        setLiteLLMPackageRoot(packageRoot);
        try {
          await startLiteLLMSupervisor();
        } catch (err) {
          console.error(
            "[EXULU] LiteLLM supervisor failed to start:",
            (err as Error).message,
          );
          // Do not throw — Exulu keeps booting so the admin UI is reachable
          // to debug. Agent runs will fail with LITELLM_NOT_READY until the
          // operator fixes the underlying issue.
        }
      }

      // Whisper transcription server. Unlike LiteLLM, we never auto-spawn
      // it from the main app — it runs as its own process (typically on a
      // GPU host) via `npx @exulu/backend exulu-start-whisper`. The main
      // app only consumes it over HTTP when TRANSCRIPTION_SERVER is set.
      if (process.env.TRANSCRIPTION_SERVER) {
        // Start the polling loop unconditionally — it's resilient to the
        // whisper server being temporarily down (pollOnce treats an
        // unreachable server as transient and retries next tick). Gating the
        // start on a one-shot boot-time health probe was a race: if whisper
        // wasn't up yet when the main app booted (e.g. still loading models),
        // the probe threw, the loop never started, and completed jobs were
        // never reconciled — rows stuck in "transcribing" forever.
        startTranscriptionPollingLoop();
        try {
          const health = await transcriptionClient.health();
          console.log(
            `[EXULU] Transcription: enabled (server=${process.env.TRANSCRIPTION_SERVER}, ` +
            `device=${health.device}, GPU=${health.gpu.available ? "enabled" : "disabled"}, ` +
            `diarization=${health.diarization ? "enabled" : "disabled"})`,
          );
        } catch (err) {
          console.warn(
            `[EXULU] TRANSCRIPTION_SERVER set but not reachable yet: ${(err as Error).message}. ` +
            `Polling loop is running; jobs will reconcile once the server is up.`,
          );
        }
      } else {
        console.log(
          "[EXULU] Transcription: disabled (TRANSCRIPTION_SERVER not set). " +
          "Start a whisper server with `npx @exulu/backend exulu-start-whisper`.",
        );
      }

      // Recall.ai meeting bots: always print the region + enabled/disabled
      // summary on startup (RECALL-AI.AGENT.md §"Human-required setup").
      logRecallStartup();
      if (recallEnabled()) {
        // Webhook delivery is ACK-first, so lost events must be reconciled
        // from Recall's own state or jobs strand in queued/transcribing.
        startRecallReconcileLoop();
      }

      // Expired stored document text (derived/ in the file bucket). Only the HTTP
      // server process gets here (workers boot elsewhere); replicas may all sweep.
      if (this._config?.fileUploads?.s3Bucket) {
        // Timers are unref'd and no signal listener is added: a SIGINT/SIGTERM
        // listener would stop Node's default exit on those signals.
        startDerivedSweep(this._config);
      }

      return this._expressApp;
    },
  };

  public get expressApp(): Express {
    if (!this._expressApp) {
      throw new Error(
        "Express app not initialized, initialize it by calling await ExuluApp.create() first.",
      );
    }
    return this._expressApp;
  }

  public tool(id: string): ExuluTool | undefined {
    return this._tools.find((x) => x.id === id);
  }

  public tools(): ExuluTool[] {
    return this._tools;
  }

  public async agent(id: string, include: {
    source: {
      code: boolean;
      database: boolean;
    }
  } = {
      source: {
        code: true,
        database: true
      }
    }
  ): Promise<ExuluAgent | undefined> {

    let agentInstance: ExuluAgent | undefined;

    // First check if the agent is defined as code
    // and provided to the ExuluApp constructor.
    if (this._agents.length > 0 && include.source.code) {
      agentInstance = this._agents.find((x) => x.id === id);
      if (agentInstance) {
        if (!agentInstance.RBAC) {
          // Set default RBAC for agents that are defined
          // as code in the ExuluApp constructor to public.
          agentInstance.RBAC = {
            type: "public",
            users: [],
            roles: [],
          }
          agentInstance.rights_mode = "public";
        }
        agentInstance.source = "code";
        return agentInstance;
      }
    }
    if (include.source.database) {
      // If not, check if the agent is defined in the database.
      const { db } = await postgresClient();
      agentInstance = await db
        .from("agents")
        .where({
          id,
        })
        .first();

      if (!agentInstance) {
        throw new Error("Agent instance not found.");
      }

      const agentRbac = await RBACResolver(
        db,
        "agent",
        agentInstance.id,
        agentInstance.rights_mode || "private",
      );
      agentInstance.RBAC = agentRbac;

      if (!agentInstance) {
        throw new Error("Agent instance not found.");
      }
      return agentInstance;
    }

    return undefined;
  }

  public queues(): ExuluQueueConfig[] {
    return this._queues;
  }

  public async agents(include: {
    source: {
      code: boolean;
      database: boolean;
    }
  } = {
      source: {
        code: true,
        database: true
      }
    }
  ): Promise<ExuluAgent[]> {

    const { db } = await postgresClient();
    let agents: ExuluAgent[] = [];

    if (include.source.database) {
      agents = await db.from("agents");
    }

    if (include.source.code) {
      for (const agent of agents) {
        const agentRbac = await RBACResolver(db, "agent", agent.id, agent.rights_mode || "private");
        agent.RBAC = agentRbac;
      }
      if (this._agents.length > 0) {
        agents = [
          ...this._agents.map((agent) => {
            if (!agent.RBAC) {
              // Set default RBAC for agents that are defined
              // as code in the ExuluApp constructor to public.
              agent.RBAC = {
                type: "public",
                users: [],
                roles: [],
              }
              agent.rights_mode = "public";
            }
            agent.source = "code";
            return agent;
          }),
          ...agents
        ];
      }
    }

    return agents;
  }

  public context(id: string): ExuluContext | undefined {
    return this.registry.contexts.find((x) => x.id === id);
  }

  public get contexts(): ExuluContext[] {
    return [...this.registry.contexts];
  }

  /** For long-running SDK clients. HTTP and worker entry points refresh automatically. */
  public async refreshContexts() {
    const { db } = await postgresClient();
    if (this.registry.enabled) await this.registry.refresh(db);
    else await this.registry.initialize(db);
  }

  public get audit(): AuditLogger {
    return this._audit ?? getAuditLogger(this._config ?? {});
  }

  /** The deployment's ExuluConfig, for background/webhook code paths that
   *  have no request to read it off (e.g. the Recall webhook handler). */
  public get config(): ExuluConfig {
    return this._config ?? ({} as ExuluConfig);
  }

  public embeddings = {
    generate: {
      one: async ({ context: contextId, item: itemId }: { context: string; item: string }) => {
        const { db } = await postgresClient();
        const item = await db
          .from(getTableName(contextId))
          .where({ id: itemId })
          .select("*")
          .first();
        const context = this.contexts.find((x) => contextId === x.id);

        if (!context) {
          throw new Error(`Context ${contextId} not found in registry.`);
        }

        return await context.embeddings.generate.one({
          item,
          trigger: "api",
          config: this._config || ({} as ExuluConfig),
        });
      },
      all: async ({ context: contextId }: { context: string }) => {
        const context = this.contexts.find((x) => contextId === x.id);
        if (!context) {
          throw new Error(`Context ${contextId} not found in registry.`);
        }
        return await context.embeddings.generate.all(
          this._config || ({} as ExuluConfig),
          undefined,
          undefined,
        );
      },
    },
  };

  public bullmq = {
    workers: {
      create: async (queues?: string[]) => {

        const license = checkLicense()
        if (!license["queues"]) {
          throw new Error(`[EXULU] You are not licensed to use queues so cannot instantiate workers. Please set your EXULU_ENTERPRISE_LICENSE env variable.`);
        }

        console.log(`
                    ███████╗██╗  ██╗██╗   ██╗██╗      ██╗   ██╗
                    ██╔════╝╚██╗██╔╝██║   ██║██║      ██║   ██║
                    █████╗   ╚███╔╝ ██║   ██║██║      ██║   ██║
                    ██╔══╝   ██╔██╗ ██║   ██║██║      ██║   ██║
                    ███████╗██╔╝ ██╗╚██████╔╝███████╗╚██████╔╝
                    ╚══════╝╚═╝  ╚═╝ ╚═════╝ ╚══════╝ ╚═════╝
                    Intelligence Management Platform - Workers

                    `);

        if (!this._config) {
          throw new Error(
            "Config not initialized, make sure to call await ExuluApp.create() first when starting your server.",
          );
        }

        // Worker processes run separately from the HTTP server and never go
        // through express.init() (where the LiteLLM supervisor is started), but
        // they still resolve models/OCR/embeddings through the proxy. Flip this
        // process into client mode so waitForLiteLLMReady() health-probes the
        // server-managed proxy instead of trying to spawn its own (which would
        // collide on LITELLM_PORT, and fails with "package root not set"
        // because the worker boot path never sets one). No-op when LiteLLM is
        // disabled or this process already supervises its own proxy.
        if (isLiteLLMEnabled()) {
          enableLiteLLMClientMode();
        }

        let tracer: Tracer | undefined;

        if (this._config?.telemetry?.enabled) {
          tracer = trace.getTracer("exulu", "1.0.0"); // todo link to Exulu version
        }

        // Either a specific logger transport is defined for workers, or a global one for the entire app, or if
        // no transports are defined, we use the console transport as a default logger fallback.
        const transports = this._config?.workers?.logger?.winston?.transports ??
          this._config?.logger?.winston?.transports ?? [consoleTransport];

        const logger = createLogger({
          enableOtel: this._config?.workers?.telemetry?.enabled ?? false,
          transports,
        });

        console.log = createLogMethod(logger, "info");
        console.info = createLogMethod(logger, "info");
        console.warn = createLogMethod(logger, "warn");
        console.error = createLogMethod(logger, "error");
        console.debug = createLogMethod(logger, "debug");

        // Allow a dev that creates a worker to optionally define
        // a list of queue names the worker should listen to. If not
        // defined, the worker will listen to all queues.
        let filteredQueues = this._queues;

        if (queues) {
          filteredQueues = filteredQueues.filter((q) => queues.includes(
            q.queue.name
          ));
        }

        await this.refreshContexts();
        // Create ContextSource schedulers
        const contexts = this.registry.contexts;
        let sources: (ExuluContextSource & { context: string })[] = [];
        for (const context of contexts) {
          for (const source of context.sources) {
            sources.push({
              ...source,
              context: context.id,
            });
          }
        }

        if (sources.length > 0) {
          console.log("[EXULU] Creating ContextSource schedulers for", sources.length, "sources.");
          for (const source of sources) {
            const queue = await source.config?.queue;
            if (!queue) {
              console.warn("[EXULU] No queue configured for source", source.name);
              continue;
            }
            if (queue && source.config?.schedule) {
              console.log(
                "[EXULU] Creating ContextSource scheduler for",
                source.name,
                "in queue",
                queue.queue?.name,
              );
              await queue.queue?.upsertJobScheduler(
                source.id,
                {
                  pattern: source.config?.schedule,
                },
                {
                  // default job data
                  name: `${source.id}-job`,
                  data: {
                    source: source.id,
                    context: source.context,
                    type: "source",
                    inputs: {},
                  },
                  opts: {
                    backoff: {
                      type: source.config.backoff?.type || "exponential",
                      delay: source.config.backoff?.delay || 2000,
                    },
                    attempts: source.config.retries || 3,
                    removeOnFail: 200,
                  },
                },
              );
            }
          }
        }

        // Retire the repeatable job persisted by older versions of the worker.
        const maps = filteredQueues.find(q => q.queue.name === global_queues.projections);
        await maps?.queue.removeJobScheduler("maintain-projections");
        return await createWorkers(
          filteredQueues,
          this._config,
          this.registry.contexts,
          this._evals,
          this._tools,
          tracer,
          this.registry,
        );
      },
    },
  };

  private server = {
    express: {
      init: async (): Promise<Express> => {
        if (!this._expressApp) {
          throw new Error("Express app not initialized.");
        }

        const app = this._expressApp;

        let tracer: Tracer | undefined;
        if (this._config?.telemetry?.enabled) {
          tracer = trace.getTracer("exulu", "1.0.0"); // todo link to Exulu version
        }

        const transports = this._config?.logger?.winston?.transports ?? [consoleTransport];

        const logger = createLogger({
          enableOtel: this._config?.telemetry?.enabled ?? false,
          transports,
        });

        console.log = createLogMethod(logger, "info");
        console.info = createLogMethod(logger, "info");
        console.warn = createLogMethod(logger, "warn");
        console.error = createLogMethod(logger, "error");
        console.debug = createLogMethod(logger, "debug");

        if (!this._config) {
          throw new Error(
            "Config not initialized, make sure to call await ExuluApp.create() first when starting your server.",
          );
        }

        await this.refreshContexts();
        await createExpressRoutes(
          app,
          this._tools,
          this.registry.contexts,
          this._config,
          this._evals,
          tracer,
          this.registry,
        );

        if (this._config?.MCP.enabled) {
          const mcp = new ExuluMCP();
          await mcp.create({
            express: app,
            allTools: this._tools,
            allContexts: this.registry.contexts,
            config: this._config,
          });
        }

        return app;
      },
    },
  };
}
