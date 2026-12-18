import { AUDIT_EVENT_TYPES } from "../event";
import type { AuditEvent, AuditSkillRequestInput } from "../event";

/**
 * One event per request a skill action sends. The field list is closed on
 * purpose: skill, action, method, host, path (never the query), HTTP status,
 * duration, user and agent ids. Headers, query values, bodies and answers
 * never reach this function, so none can ride along.
 */
export const buildSkillRequestEvent = (
  ctx: AuditSkillRequestInput,
  opts: { nowIso?: () => string } = {},
): AuditEvent => {
  const nowIso = opts.nowIso ?? (() => new Date().toISOString());
  return {
    v: 1,
    ts: nowIso(),
    type: AUDIT_EVENT_TYPES.SKILL_REQUEST_SENT,
    actor: {
      kind: "agent",
      userId: ctx.userId === undefined || ctx.userId === null ? undefined : String(ctx.userId),
    },
    context: { agentId: ctx.agentId },
    status: ctx.reason !== undefined || ctx.httpStatus === undefined ? "error" : "ok",
    durationMs: ctx.durationMs,
    data: {
      skillId: ctx.skill.id,
      skillName: ctx.skill.name,
      skillVersion: ctx.skill.version,
      action: ctx.action,
      method: ctx.method,
      host: ctx.host,
      path: ctx.path.split(/[?#]/)[0],
      httpStatus: ctx.httpStatus,
      reason: ctx.reason,
    },
  };
};
