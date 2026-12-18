import { AUDIT_EVENT_TYPES } from "../event";
import type { AuditConnectorCallInput, AuditEvent } from "../event";

/**
 * One event per call of a connector tool. The field list is closed on purpose:
 * connector, tool, whether it changes data, the outcome code, user and agent ids.
 * Inputs, answers and tokens never reach this function.
 */
export const buildConnectorCallEvent = (
  ctx: AuditConnectorCallInput,
  opts: { nowIso?: () => string } = {},
): AuditEvent => {
  const nowIso = opts.nowIso ?? (() => new Date().toISOString());
  const status: AuditEvent["status"] =
    ctx.outcome === "ok"
      ? "ok"
      : ctx.outcome === "not_connected" || ctx.outcome === "signed_out"
        ? "auth_required"
        : ctx.outcome === "no_approver" || ctx.outcome === "no_user" || ctx.outcome === "host_not_approved"
          ? "denied"
          : "error";
  return {
    v: 1,
    ts: nowIso(),
    type: AUDIT_EVENT_TYPES.CONNECTOR_CALL,
    actor: {
      kind: "agent",
      userId: ctx.userId === undefined || ctx.userId === null ? undefined : String(ctx.userId),
    },
    context: { agentId: ctx.agentId },
    status,
    durationMs: ctx.durationMs,
    data: {
      connectorId: ctx.connector.id,
      connectorName: ctx.connector.name,
      tool: ctx.tool,
      changesData: ctx.changesData,
      outcome: ctx.outcome,
    },
  };
};
