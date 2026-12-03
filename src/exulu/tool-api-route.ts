/**
 * POST /tools/:id — runs one ExuluTool directly, without an agent.
 *
 * Only tools that opted in with `api: { enabled: true }` are reachable; any
 * other id answers 404, the same as an id that does not exist, so the route
 * does not list an instance's tools to whoever asks.
 *
 * What differs from a tool call inside a chat:
 * - Nobody approves it. `needsApproval` guards a MODEL's decision to call a
 *   tool; here the caller made the request themselves.
 * - There is no agent, so no agent-level tool configuration. `toolVariablesConfig`
 *   carries the declared defaults of the tool's config params ("variable"
 *   params are refused at construction, see ExuluTool).
 * - There is no session: `sessionID` and `saveSessionFile` are undefined.
 *   A tool that returns a file uses `upload`.
 *
 * Any authenticated caller may call an enabled tool. What that caller may see
 * or change is the tool's own business: it receives `user` exactly as in a
 * chat and must read data through the contexts' RBAC-aware methods.
 *
 * The body is validated against the tool's `inputSchema` and only the PARSED
 * value is passed on; the injected fields are spread after it. A caller can
 * therefore not smuggle in `user` or `exuluConfig`.
 *
 * Built from injected deps so the HTTP contract is unit-testable
 * (tool-api-route.test.ts); routes.ts wires the real ones.
 */
import type { Express, Request, Response } from "express";
import { randomUUID } from "node:crypto";

import type { User } from "@EXULU_TYPES/models/user";

import type { ExuluConfig } from "./app";
import type { ExuluContext } from "./context";
import { isInterimToolStatus, isToolProgress } from "./document-cache/progress";
import type { ExuluTool } from "./tool";

export const TOOL_API_ROUTE_PATH = "/tools/:id";

export type ToolApiCallRecord = {
  tool: ExuluTool;
  user: User;
  req: Request;
  toolCallId: string;
  input: unknown;
  output: unknown;
  status: "ok" | "error";
  error?: unknown;
  durationMs: number;
};

export type ToolApiRouteDeps = {
  authenticate: (
    req: Request,
  ) => Promise<{ user?: User; error?: boolean; code?: number; message?: string }>;
  tools: ExuluTool[];
  contexts?: ExuluContext[];
  config?: ExuluConfig;
  /** The `upload` helper a tool gets in a chat (templates/tools/tool-upload.ts). */
  buildUpload?: (config: ExuluConfig | undefined, user: User) => unknown;
  /** The `artifacts` helper a tool gets in a chat (templates/tools/tool-artifacts.ts). */
  buildArtifacts?: (user: User, tool: { id: string; name: string }) => unknown;
  /** Statistics and audit. Awaited; a throw here fails the request (audit may be fail-closed). */
  onCall?: (record: ToolApiCallRecord) => Promise<void>;
};

/** Declared defaults of the tool's config params, keyed by name. */
export const toolConfigDefaults = (tool: ExuluTool): Record<string, unknown> =>
  Object.fromEntries(
    (tool.config ?? []).filter((c) => c.default !== undefined).map((c) => [c.name, c.default]),
  );

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  !!value && typeof value === "object" && Symbol.asyncIterator in (value as object);

export function registerToolApiRoutes(app: Express, deps: ToolApiRouteDeps): void {
  app.post(TOOL_API_ROUTE_PATH, async (req: Request, res: Response) => {
    const tool = deps.tools.find((t) => t.id === req.params.id);
    if (!tool || tool.api?.enabled !== true) {
      res.status(404).json({ detail: "Tool not found." });
      return;
    }

    const auth = await deps.authenticate(req);
    const user = auth.user;
    if (!user?.id) {
      res.status(auth.code ?? 401).json({ detail: auth.message ?? "Authentication required." });
      return;
    }

    // An API key scoped to a set of agents was issued for those agents only;
    // a tool call outside any agent is not covered by it.
    if (user.type === "api" && user.scope_mode && user.scope_mode !== "admin") {
      res.status(403).json({ detail: "This API key is scoped to agents and cannot call tools directly." });
      return;
    }

    let input: Record<string, unknown> = {};
    if (tool.inputSchema) {
      const parsed = await tool.inputSchema.safeParseAsync(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          detail: "The request body does not match the tool's input schema.",
          issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        });
        return;
      }
      input = (parsed.data ?? {}) as Record<string, unknown>;
    }

    const execute = tool.tool?.execute as
      | ((inputs: unknown, options: unknown) => unknown)
      | undefined;
    if (!execute) {
      res.status(500).json({ detail: "Tool has no execute function." });
      return;
    }

    const toolCallId = `${tool.id}_${randomUUID()}`;
    const started = Date.now();
    let output: unknown;
    let status: "ok" | "error" = "ok";
    let failure: unknown;

    try {
      const response = await execute(
        {
          ...input,
          user,
          req,
          contexts: Object.fromEntries((deps.contexts ?? []).map((c) => [c.id, c])),
          exuluConfig: deps.config,
          upload: deps.buildUpload?.(deps.config, user),
          artifacts: deps.buildArtifacts?.(user, { id: tool.id, name: tool.name }),
          toolVariablesConfig: toolConfigDefaults(tool),
          allExuluTools: deps.tools,
          currentTools: [tool],
        },
        { toolCallId, messages: [] },
      );
      if (isAsyncIterable(response)) {
        // Same rule as in a chat: interim progress objects are not the result,
        // the last real value is.
        for await (const value of response) {
          if (!isInterimToolStatus(value) && !isToolProgress(value)) output = value;
        }
      } else {
        output = response;
      }
    } catch (error) {
      status = "error";
      failure = error;
    }

    try {
      await deps.onCall?.({
        tool,
        user,
        req,
        toolCallId,
        input,
        output,
        status,
        error: failure,
        durationMs: Date.now() - started,
      });
    } catch (error) {
      console.error(`[EXULU] tool api: recording the call to "${tool.id}" failed:`, error);
      res.status(500).json({ detail: "The tool call could not be recorded." });
      return;
    }

    if (status === "error") {
      console.error(`[EXULU] tool api: "${tool.id}" threw:`, failure);
      res.status(500).json({
        detail: failure instanceof Error ? failure.message : "The tool failed.",
      });
      return;
    }

    res.status(200).json(output ?? {});
  });
}
