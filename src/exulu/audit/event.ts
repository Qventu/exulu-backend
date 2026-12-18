import type { ExuluAuthConfig } from "@SRC/exulu/auth/types";

export type AuditClient = {
  ip?: string;
  userAgent?: string;
  referer?: string;
  origin?: string;
  forwardedFor?: string;
};

export const AUDIT_EVENT_TYPES = {
  TOOL_CALL: "tool.call",
  SKILL_SANDBOX_CREATED: "skill.sandbox.created",
  SKILL_REQUEST_SENT: "skill.request.sent",
  CONNECTOR_CALL: "connector.call",
} as const;

export type AuditEvent = {
  v: 1;
  ts: string; // ISO-8601 UTC
  type: string; // dotted namespace, e.g. "tool.call"
  actor: {
    kind?: "user" | "agent" | "system";
    userId?: string;
    email?: string;
    roleId?: string;
    projectId?: string;
  };
  context?: {
    sessionId?: string;
    agentId?: string;
    agentName?: string;
    toolCallId?: string;
    [k: string]: unknown;
  };
  target?: { kind?: string; id?: string; name?: string; [k: string]: unknown };
  credential?: {
    provider: string;
    authType: "oauth" | "user_credentials";
    account?: string;
    scopes?: string[];
    expiresAt?: string | null;
  };
  status: "ok" | "error" | "denied" | "auth_required";
  error?: { name?: string; message: string };
  data?: Record<string, unknown>;
  durationMs?: number;
  truncated?: Record<string, boolean>;
  client?: AuditClient;
};

// Context handed to the tool-call emitter (see emitters/tool-call.ts).
export type AuditToolCallInput = {
  durationMs: number;
  agent?: { id?: string; name?: string; slug?: string };
  tool: { id: string; name: string; category?: string; authentication?: ExuluAuthConfig };
  builtin: boolean;
  user?: { id?: unknown; email?: string; role?: { id?: unknown } };
  projectId?: string;
  sessionID?: string;
  toolCallId?: string;
  input: unknown;
  output: unknown;
  status: "ok" | "error" | "auth_required";
  error?: unknown;
  client?: AuditClient;
};

// Context handed to the skill-sandbox emitter (see emitters/skill-sandbox.ts).
export type AuditSkillSandboxInput = {
  sessionID?: string;
  agent?: { id?: string; name?: string; slug?: string };
  user?: { id?: unknown; email?: string; role?: { id?: unknown } };
  projectId?: string;
  skills: Array<{ id: string; name: string; version?: number }>;
  grantedNames: string[];
  withheldNames: string[];
  skippedNames: string[];
  strippedSecretCount: number;
  degradedSandbox: boolean;
  client?: AuditClient;
};

// Context handed to the skill-request emitter (see emitters/skill-request.ts).
// Deliberately closed: no header, query string, body, input or answer text.
export type AuditSkillRequestInput = {
  skill: { id: string; name: string; version: number };
  action: string;
  method: string;
  host: string;
  /** The path only: never the query string. */
  path: string;
  /** The HTTP status the service answered; absent when the call did not get an answer. */
  httpStatus?: number;
  /**
   * Set when the call was refused or failed; the reason code only, never message text.
   * Refused before sending: "changed" (the definition differs from the turn's), "no_approver"
   * (a changing action where nobody can approve it), "unavailable" (the skill's actions could
   * not be read again, or no file storage), "changes_data" (a test call of a changing action).
   */
  reason?:
    | "waiting"
    | "missing_key"
    | "blocked"
    | "bad_input"
    | "failed"
    | "changed"
    | "no_approver"
    | "unavailable"
    | "changes_data";
  durationMs: number;
  userId?: unknown;
  agentId?: string;
};

// Context handed to the connector-call emitter (see emitters/connector-call.ts).
// Deliberately closed: no input, no answer text, no token, no address.
export type AuditConnectorCallInput = {
  connector: { id: string; name: string };
  /** The server's own tool name. */
  tool: string;
  changesData: boolean;
  /** One code per call; never message text. */
  outcome:
    | "ok"
    | "server_error"
    | "not_connected"
    | "signed_out"
    | "forbidden"
    | "changed"
    | "unavailable"
    | "no_approver"
    | "no_user"
    | "host_not_approved"
    | "failed";
  durationMs: number;
  userId?: unknown;
  agentId?: string;
};
