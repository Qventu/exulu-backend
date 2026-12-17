import type { Item } from "@EXULU_TYPES/models/item";
import type { Tool } from "ai";
import { tool } from "ai";
import { z } from "zod";
import type { ExuluConfig } from "./app";
import type { ReadingStatus, ToolProgress } from "./document-cache/progress";
import type { User } from "@EXULU_TYPES/models/user";
import { sanitizeName } from "@SRC/utils/sanitize-name";
import { randomUUID } from "node:crypto";
import { exuluApp } from "./app/singleton";
import { resolveModel } from "./resolve-model";
import type { ExuluAuthConfig } from "./auth/types";
import { validateAuthConfig } from "./auth/validate";
import { authRegistry } from "./auth/registry";
import { wrapExecuteWithAuth } from "./auth/wrap-execute";

// Tool kinds a package consumer is allowed to declare. "function" is the
// normal custom tool; "web_search" and "skill" are categorization hints that
// don't change how the id is resolved.
export const PUBLIC_TOOL_TYPES = ["function", "web_search", "skill", "context"] as const;
export type PublicToolType = (typeof PUBLIC_TOOL_TYPES)[number];

// "agent" and "context" are framework-managed and intentionally NOT part of
// PublicToolType. Exulu creates these itself: "agent" for agent-as-tool
// instrumentation and "context" for the internal
// retrieval tools. Their id carries a contract — e.g. an "agent" tool's id
// MUST be a real agent UUID, since hydration looks the agent up by it — so a
// consumer setting type:"agent" by mistake produces a UUID lookup crash. Build
// them via ExuluTool.internal() instead of the public constructor.
export type ToolType = PublicToolType | "agent" | "context";

/**
 * Direct HTTP access to a tool, without an agent in between. An object rather
 * than a boolean so later options (rate limits, roles, …) have a place.
 */
export type ExuluToolApiConfig = {
  /**
   * true registers `POST /tools/<id>`: any authenticated caller may run the
   * tool with a JSON body matching `inputSchema`. Default false.
   */
  enabled: boolean;
};

export class ExuluTool {
  // Must begin with a letter (a-z) or underscore (_). Subsequent characters in a name can be letters, digits (0-9), or
  // underscores and be a max length of 80 characters and at least 5 characters long.
  // The ID is used for storing references to tools so it is important it does not change.
  public id: string;
  public name: string;
  public description: string;
  public category: string;
  public inputSchema?: z.ZodType;
  public type: ToolType;
  public tool: Tool;
  public needsApproval: boolean;
  /**
   * Dynamic approval check (memory tools): decides per call whether the
   * approval card is shown. When set, the AI SDK wrapper uses it instead of
   * the boolean and never applies the "Allow for this chat" shortcut.
   */
  public needsApprovalFn?: (input: unknown, options: { toolCallId: string; messages: unknown[] }) => Promise<boolean>;
  /**
   * Calls for which approval is ALWAYS asked, even when the user allowed the tool for this
   * chat (e.g. save_to_project with overwrite: true). Only narrows the shortcut: a call whose
   * approval was already answered is still honoured by the approval wiring.
   * Ignored for tools that set `needsApprovalFn` (that check decides every call on its own).
   */
  public alwaysAskWhen?: (input: unknown) => boolean;
  /**
   * Narrows `needsApproval: true` to some calls (read_web_page: only an address that is new
   * to the conversation). A call it answers `false` for runs unasked; every other call is
   * treated like any approval tool, so "allowed for this chat" and a run that approves
   * tools automatically still apply. Ignored for tools that set `needsApprovalFn`.
   */
  public needsApprovalOnlyWhen?: (
    input: unknown,
    options: { toolCallId: string; messages: unknown[] },
  ) => boolean | Promise<boolean>;
  public authentication?: ExuluAuthConfig;
  /** Always set; `{ enabled: false }` unless the tool opted in. See ExuluToolApiConfig. */
  public api: ExuluToolApiConfig;
  public config: {
    name: string;
    description: string;
    type: "boolean" | "string" | "number" | "variable" | "json";
    default?: string | boolean | number | object;
  }[];

  constructor({
    id,
    name,
    description,
    category,
    inputSchema,
    type,
    execute,
    config,
    needsApproval,
    needsApprovalFn,
    alwaysAskWhen,
    needsApprovalOnlyWhen,
    authentication,
    api,
  }: {
    id: string;
    name: string;
    description: string;
    category?: string;
    inputSchema?: z.ZodType;
    type: PublicToolType;
    config: {
      name: string;
      description: string;
      type: "boolean" | "string" | "number" | "variable" | "json";
      default?: string | boolean | number | object;
    }[];
    needsApproval?: boolean;
    // Same intent as needsApproval but evaluated per call (memory tools: only
    // approval-gate a write the caller may actually make). See the
    // needsApprovalFn property doc above.
    needsApprovalFn?: (input: unknown, options: { toolCallId: string; messages: unknown[] }) => Promise<boolean>;
    alwaysAskWhen?: (input: unknown) => boolean;
    // See the needsApprovalOnlyWhen property doc above.
    needsApprovalOnlyWhen?: (
      input: unknown,
      options: { toolCallId: string; messages: unknown[] },
    ) => boolean | Promise<boolean>;
    // When set, Exulu wraps execute with the appropriate authentication flow:
    // - oauth: 3-legged OAuth 2.0 (execute runs with a valid access token
    //   for the calling (toolId, userId); short-circuits with an authorization
    //   URL when no token exists).
    // - user_credentials: user-supplied credentials collected in-chat and
    //   stored per (provider, userId); wrap dispatch added in Phase 2.
    authentication?: ExuluAuthConfig;
    // Opt-in to `POST /tools/<id>` (tool-api-route.ts). Such a call has no
    // agent: nobody approves it (needsApproval does not apply — the caller's
    // request IS the decision) and no agent row supplies config values, so a
    // tool with a "variable" config param cannot be exposed this way.
    api?: Partial<ExuluToolApiConfig>;
    // The AI SDK's wrapped tool.execute is invoked with (input, options),
    // where options carries fields like `toolCallId` and `messages`. We
    // expose `options` as a second arg so tools that need it (e.g.
    // image_generation, which needs toolCallId to scope persistence) can
    // read it; tools that don't simply ignore it. Typed loosely as `any`
    // because the AI SDK options shape is provider-specific.
    // `inputs` carries the model's arguments plus injected context (sessionID,
    // user, contexts, exuluConfig, …). Inside a routine run it also carries
    // `routine` (RoutineHandle): `await inputs.routine?.runs.current.update({ status })`.
    // It is undefined in a normal chat, so always use `?.`.
    execute: (inputs: any, options?: any) =>
      | Promise<{
          result?: string;
          job?: string;
          items?: Item[];
        }>
      | AsyncGenerator<
          | {
              result?: string;
              job?: string;
              items?: Item[];
            }
          // Interim "reading document" progress: the AI SDK shows it as a preliminary
          // result; the last yielded value is the real one.
          | ReadingStatus
          // Generic interim progress (`yield toolProgress("Step", done, total)`): shown as a
          // progress bar on the tool card, never sent to the model.
          | ToolProgress
        >;
  }) {
    // Guard for JS consumers (no compile-time check) and for any cast that
    // sneaks a framework-managed type past the narrowed param type above.
    if (!(PUBLIC_TOOL_TYPES as readonly string[]).includes(type)) {
      throw new Error(
        `ExuluTool "${id}": invalid type "${type}". Allowed types are ${PUBLIC_TOOL_TYPES.join(
          ", ",
        )}. The "agent" and "context" types are managed by Exulu internally and cannot be set on a tool.`,
      );
    }
    if (authentication) {
      validateAuthConfig(id, authentication);
      authRegistry.register(id, authentication);
    }
    this.api = { enabled: api?.enabled === true };
    if (this.api.enabled) {
      const variables = config.filter((c) => c.type === "variable").map((c) => c.name);
      if (variables.length > 0) {
        throw new Error(
          `ExuluTool "${id}": api.enabled is not possible with "variable" config params (${variables.join(
            ", ",
          )}). Their values come from an agent's tool configuration, and a call to /tools/${id} has no agent.`,
        );
      }
    }
    this.authentication = authentication;
    this.id = id;
    this.config = config;
    this.needsApproval = needsApproval ?? true;
    this.needsApprovalFn = needsApprovalFn;
    this.alwaysAskWhen = alwaysAskWhen;
    this.needsApprovalOnlyWhen = needsApprovalOnlyWhen;
    this.category = category || "default";
    this.name = name;
    this.description = description;
    this.inputSchema = inputSchema;
    this.type = type;
    this.tool = tool({
      description: description,
      inputSchema: inputSchema || z.object({}),
      execute: authentication ? wrapExecuteWithAuth(id, authentication, execute) : execute,
    });
  }

  /**
   * Framework-only factory for tools whose `type` is managed by Exulu itself —
   * "agent" (agent-as-tool instrumentation) and "context" (internal retrieval
   * tools). NOT part of the public API: package consumers must use
   * `new ExuluTool(...)`, which only accepts a {@link PublicToolType}. Building
   * the tool as a "function" and then setting the managed type bypasses the
   * constructor guard without weakening it for consumers.
   */
  static internal(
    params: Omit<ConstructorParameters<typeof ExuluTool>[0], "type"> & { type: ToolType },
  ): ExuluTool {
    const instance = new ExuluTool({ ...params, type: "function" });
    instance.type = params.type;
    return instance;
  }

  public execute = async ({
    agent: agentId,
    config,
    user,
    inputs,
    project,
    items,
  }: {
    agent: string;
    config: ExuluConfig;
    user?: User;
    inputs: any;
    project?: string;
    items?: string[];
  }) => {
    console.log("[EXULU] Calling tool execute directly", {
      agentId,
      config,
      user,
      inputs,
      project,
      items,
    });

    const agent = await exuluApp.get().agent(agentId);
    if (!agent) {
      throw new Error("Agent not found.");
    }

    const { convertExuluToolsToAiSdkTools } = await import(
      "@SRC/templates/tools/convert-exulu-tools-to-ai-sdk-tools"
    );

    const tools = await convertExuluToolsToAiSdkTools(
      [this],
      [],
      [],
      [],
      agent.tools,
      undefined,
      user,
      config,
      undefined,
      undefined,
      project,
      items,
      undefined,
      agent,
    );

    const tool = tools[sanitizeName(this.name)] || tools[this.name] || tools[this.id];
    if (!tool?.execute) {
      throw new Error("Tool " + sanitizeName(this.name) + " not found in " + JSON.stringify(tools));
    }

    console.log("[EXULU] Tool found", this.name);

    const toolCallId = this.id + "_" + randomUUID();

    console.log("[EXULU] Calling tool execute", {
      inputs,
      toolCallId,
      messages: [],
    });

    const generator = tool.execute(inputs, {
      toolCallId,
      messages: [],
    });

    let lastValue;
    for await (const chunk of generator) {
      lastValue = chunk;
    }

    if (typeof lastValue === "string") {
      lastValue = JSON.parse(lastValue);
    }
    if (lastValue?.result && typeof lastValue.result === "string") {
      lastValue.result = JSON.parse(lastValue.result);
    }
    return lastValue;
  };
}
