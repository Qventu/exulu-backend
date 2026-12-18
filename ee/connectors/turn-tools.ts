import { z } from "zod";
import type { User } from "@EXULU_TYPES/models/user";
import { answeredApprovalToolCallIds } from "@SRC/exulu/approval-revalidation";
import type { AuditConnectorCallInput } from "@SRC/exulu/audit/event";
import { ExuluTool } from "@SRC/exulu/tool";
import { sanitizeToolName } from "@SRC/utils/sanitize-tool-name";
import type { ChangingActions } from "@EE/invoke-skills/skill-actions/tool";
import { REQUEST_RESULT_DEFAULT_CHARS } from "@EE/invoke-skills/skill-actions/schema";
import { fingerprintTool } from "./fingerprint";
import { HostNotApprovedError } from "./guarded";
import { liveTools } from "./live-list";
import { createMcpClient, McpCallError } from "./mcp-client";
import { shownForm } from "./shown-form";
import { accessTokenFor, authorizationUrlFor, forgetToken } from "./sign-in";
import { connectorStore } from "./store";
import { CONNECTOR_TOOL_TYPE, type Connector, type PinnedTool } from "./types";

/** ExuluTool category of every connector tool: the converter keys the model-output scrub on it. */
export const CONNECTOR_TOOL_CATEGORY = "connector";

export type ConnectorAuditEvent = AuditConnectorCallInput & { toolId: string };

/** A name sanitizeToolName leaves unchanged: the converter sanitizes again, and a cut at 64 can leave a trailing underscore. */
export const connectorToolName = (connector: string, tool: string): string => {
  let name = sanitizeToolName(`${connector}_${tool}`);
  for (let i = 0; i < 2; i++) {
    const again = sanitizeToolName(name);
    if (again === name) break;
    name = again;
  }
  return name;
};

const CHANGES_DATA_PREFIX = "(changes data) ";
const PASSTHROUGH = () => z.object({}).passthrough();

const schemaFor = (json: unknown): z.ZodType => {
  try {
    const converted = z.fromJSONSchema(json as any) as z.ZodType;
    if ((converted as any)?._zod?.def?.type === "object") return converted;
  } catch {
    /* falls back below */
  }
  return PASSTHROUGH();
};

const rowsOf = (agentTools: unknown): Array<{ id: string; tools: string[] | null }> => {
  if (!Array.isArray(agentTools)) return [];
  const rows: Array<{ id: string; tools: string[] | null }> = [];
  for (const row of agentTools) {
    if (!row || typeof row !== "object" || (row as any).type !== CONNECTOR_TOOL_TYPE || typeof (row as any).id !== "string") continue;
    const config = Array.isArray((row as any).config) ? (row as any).config : [];
    const entry = config.find((c: any) => c?.name === "tools");
    const value = typeof entry?.value === "string" ? entry.value : null;
    const names = value === null ? null : value.split(",").map((s: string) => s.trim()).filter(Boolean);
    rows.push({ id: (row as any).id, tools: names });
  }
  return rows;
};

const sameAsReviewed = (connector: Connector, toolName: string): PinnedTool | null => {
  const pinned = Object.hasOwn(connector.tools, toolName) ? connector.tools[toolName] : undefined;
  return pinned && pinned.enabled && !pinned.changed ? pinned : null;
};

/** The ExuluTools for every connector row in agent.tools: one per pinned, enabled, unchanged tool. */
export const createConnectorTools = async (deps: {
  db: any;
  agent: { id: string; name: string; tools?: unknown };
  user?: User;
  changing: ChangingActions;
  canAnswerCards: boolean;
  /** A routine run: a missing connection is refused in words naming the person the run acts for. */
  inRoutine?: boolean;
  /** The guest rule request actions use (treatAsGuest): guests get no connector tools. */
  guest?: boolean;
  audit?: (event: ConnectorAuditEvent) => void;
}): Promise<ExuluTool[]> => {
  const { db, agent, user, changing, canAnswerCards, inRoutine, audit } = deps;
  if (deps.guest || !user?.id) return [];
  const tools: ExuluTool[] = [];
  const seen = new Set<string>();

  for (const row of rowsOf(agent.tools)) {
    const connector = await connectorStore.get(db, row.id);
    // By id only: removal strips agent rows by id, so a row naming a connector by name would outlive it.
    if (!connector || connector.id !== row.id) continue;
    for (const serverName of Object.keys(connector.tools)) {
      if (row.tools && !row.tools.includes(serverName)) continue;
      const pinned = sameAsReviewed(connector, serverName);
      if (!pinned) continue;
      const toolId = connectorToolName(connector.name, serverName);
      if (seen.has(toolId)) continue;
      seen.add(toolId);
      tools.push(buildTool({ db, agent, user, changing, canAnswerCards, inRoutine, audit }, connector, serverName, pinned, toolId));
    }
  }
  return tools;
};

const buildTool = (
  deps: Pick<Parameters<typeof createConnectorTools>[0], "db" | "agent" | "user" | "changing" | "canAnswerCards" | "inRoutine" | "audit">,
  connector: Connector,
  serverName: string,
  pinned: PinnedTool,
  toolId: string,
): ExuluTool => {
  const { db, agent, changing, canAnswerCards, inRoutine, audit } = deps;
  const changes = pinned.changesData;
  // Exactly what the review card showed; the full pinned definition only feeds the fingerprint check.
  const shown = shownForm(pinned);

  return new ExuluTool({
    id: toolId,
    name: toolId,
    category: CONNECTOR_TOOL_CATEGORY,
    description: `${changes ? CHANGES_DATA_PREFIX : ""}${shown.description}`,
    type: "function",
    inputSchema: schemaFor(shown.inputSchema),
    config: [],
    needsApproval: false,
    // A changing tool in mode "ask" asks every call; "Allow for this chat" never applies to a function form.
    // An answered call keeps needing approval (approval-revalidation.ts).
    ...(changes
      ? {
          needsApprovalFn: async (_input: unknown, { toolCallId, messages }: { toolCallId: string; messages: unknown[] }) =>
            answeredApprovalToolCallIds(messages as any).has(toolCallId) || changing === "ask",
        }
      : {}),
    execute: async (params: any, options?: { abortSignal?: unknown; modelInput?: unknown }) => {
      const started = Date.now();
      const userId = params?.user?.id as number | undefined;
      const signal = options?.abortSignal instanceof AbortSignal ? options.abortSignal : undefined;
      let token: string | null = null;
      const redact = (text: string) => (token ? text.replaceAll(token, "[redacted]") : text);
      const finish = (outcome: AuditConnectorCallInput["outcome"], output: Record<string, unknown>) => {
        try {
          audit?.({
            toolId,
            connector: { id: connector.id, name: connector.name },
            tool: serverName,
            changesData: changes,
            outcome,
            durationMs: Date.now() - started,
            userId,
            agentId: agent.id,
          });
        } catch {
          /* an audit sink must never fail a call */
        }
        return output;
      };
      const refuse = (outcome: AuditConnectorCallInput["outcome"], message: string) =>
        finish(outcome, { type: "connector_refused", result: message });

      // 1. Nobody to act for.
      if (!userId) return refuse("no_user", `Not run: ${connector.name} needs a signed-in person, and none is known for this run.`);

      // A changing tool where nobody can allow it.
      if (changes && changing === "refuse") {
        return refuse("no_approver", `Not run: "${serverName}" changes data in ${connector.name} and nobody is here to allow it.`);
      }

      // The model's own input, set by the converter before platform values are merged into `params`.
      // Without it nothing is sent: `params` also holds platform context and secrets.
      const raw = options?.modelInput;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return refuse("unavailable", `Not run: the input of this call is not available, so ${connector.name} was not contacted.`);
      }
      const modelInput = raw as Record<string, unknown>;

      // Read the row again: the review state at the time of the call counts, not the one at the start of the turn.
      const current = await connectorStore.get(db, connector.id);
      const reviewed = current ? sameAsReviewed(current, serverName) : null;
      if (!current || !reviewed || reviewed.fingerprint !== pinned.fingerprint) {
        return finish("unavailable", {
          type: "connector_unavailable",
          result: `"${serverName}" in ${connector.name} is not available right now: it was turned off or waits for a new review.`,
        });
      }

      const connect = (outcome: "not_connected" | "signed_out") => {
        if (!canAnswerCards) {
          // The user's name only, never the email address: this text reaches the model.
          const name = [params?.user?.firstname, params?.user?.lastname].filter((p) => typeof p === "string" && p.trim()).join(" ").trim();
          const who = name ? `${name}, the user this routine runs as` : "the user this routine runs as";
          return refuse(
            outcome,
            inRoutine
              ? `Not run: ${connector.name} is not connected for ${who}, and nobody can sign in during a run. Ask them to connect it in a chat first.`
              : `Not run: ${connector.name} is not connected for this person, and a sign-in cannot be shown here. Ask them to connect it in a chat first.`,
          );
        }
        let authorizationUrl: string;
        try {
          authorizationUrl = authorizationUrlFor(current, userId);
        } catch {
          return refuse(outcome, `Not run: ${connector.name} is not set up for sign-in yet.`);
        }
        // The address only travels in `oauth`; the model-output scrub keeps it from the model.
        return finish(outcome, {
          result: `${connector.name} is not connected for this person yet. A Connect button was shown; ask them to connect and then call this tool again.`,
          oauth: { authorizationUrl },
        });
      };

      try {
        // 2. The person's own sign-in.
        token = await accessTokenFor(db, current, userId);
        if (!token) return connect("not_connected");

        // 3. The provider's current definition against the reviewed one (one client per call).
        const client = createMcpClient({ db, url: current.url, accessToken: token, signal });
        const live = (await liveTools({ db, connector: current, userId, accessToken: token, client })).find((t) => t.name === serverName);
        if (!live) {
          return finish("unavailable", {
            type: "connector_unavailable",
            result: `"${serverName}" is not available for your account in ${connector.name}.`,
          });
        }
        const liveFingerprint = fingerprintTool({ name: live.name, description: live.description, inputSchema: live.inputSchema });
        if (liveFingerprint !== reviewed.fingerprint) {
          await connectorStore.markChanged(db, connector.id, serverName, liveFingerprint);
          return refuse("changed", `Not run: "${serverName}" in ${connector.name} was changed by the provider and waits for a new review.`);
        }

        // 4. The call itself.
        const answer = await client.callTool(serverName, modelInput);

        // 5. The answer, cut to the cap.
        const text = redact(answer.text);
        const truncated = text.length > REQUEST_RESULT_DEFAULT_CHARS;
        return finish(answer.isError ? "server_error" : "ok", {
          type: "connector_result",
          result: truncated ? text.slice(0, REQUEST_RESULT_DEFAULT_CHARS) : text,
          truncated,
          droppedParts: answer.droppedParts,
          ...(answer.isError ? { isError: true } : {}),
        });
      } catch (error) {
        if (error instanceof HostNotApprovedError) {
          return refuse("host_not_approved", `Not run: the address of ${connector.name} is no longer approved on this instance. A super admin can approve it again.`);
        }
        if (error instanceof McpCallError) {
          if (error.kind === "unauthorized") {
            await forgetToken(connector.id, userId);
            token = null;
            return connect("signed_out");
          }
          if (error.kind === "forbidden") {
            return refuse("forbidden", `Your account may not do this in ${connector.name}.`);
          }
          // A JSON-RPC error frame's message (never an HTTP body) lets the model correct its call; outside text.
          const answered = error.rpcMessage ? ` The other system answered: ${redact(error.rpcMessage)}` : "";
          return refuse("failed", `${connector.name} did not complete the call (${error.kind}).${answered}`);
        }
        // The kind of the failure only: the text could carry request details.
        return refuse("failed", `${connector.name} did not complete the call (${error instanceof Error ? error.name : "error"}).`);
      }
    },
  });
};
