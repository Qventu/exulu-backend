/**
 * The skill-authoring tools follow the memory tools' consent pattern: the
 * model proposes, the user confirms on a card, and the card's choices (final
 * name, description, who may see the skill, whether to enable it on this
 * agent) travel back to the tool inside the approval response's `reason`.
 * This module is the shared contract of that payload.
 */
import type { UIMessage } from "ai";

import { VALID_RIGHTS_MODES, type ExuluRightsMode } from "@EXULU_TYPES/rbac-rights-modes";
import { normalizeRbac, type MemoryRbacInput } from "../memory/decisions";

export const SKILL_TOOL_IDS = ["skill_create", "skill_update"] as const;
export type SkillToolId = (typeof SKILL_TOOL_IDS)[number];
export const isSkillToolId = (id: string): id is SkillToolId => (SKILL_TOOL_IDS as readonly string[]).includes(id);
export const isSkillToolPartType = (type: string): boolean => type.startsWith("tool-") && isSkillToolId(type.slice("tool-".length));

/**
 * `reviewed` is what the card showed of the skill's request actions: action name to
 * fingerprint. A review is applied only with it, and only for exactly that set; a card
 * that did not show the actions (an older client) sends none and reviews nothing.
 */
export type ReviewedActions = Record<string, string>;

export type SkillDecision =
  | { v: 1; kind: "create"; name: string; description: string; rights_mode: ExuluRightsMode; rbac?: MemoryRbacInput; enableOnAgent?: boolean; reviewed?: ReviewedActions }
  | { v: 1; kind: "update"; label?: string; description?: string; enableOnAgent?: boolean; reviewed?: ReviewedActions };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const optString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * Lenient: a plain object keeps its string entries (own properties, so "__proto__" stays
 * data); anything else is no `reviewed` at all. A dropped entry cannot widen a review: the
 * set no longer matches the definitions, so nothing is approved.
 */
export function parseReviewed(v: unknown): ReviewedActions | undefined {
  if (!isRecord(v) || Array.isArray(v)) return undefined;
  const out: ReviewedActions = {};
  for (const [name, fingerprint] of Object.entries(v)) {
    if (typeof fingerprint !== "string") continue;
    Object.defineProperty(out, name, { value: fingerprint, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export function parseSkillDecision(reason: unknown): SkillDecision | undefined {
  if (typeof reason !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reason);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.v !== 1) return undefined;
  const enableOnAgent = parsed.enableOnAgent === true ? true : undefined;
  const reviewed = parseReviewed(parsed.reviewed);
  switch (parsed.kind) {
    case "create": {
      const name = optString(parsed.name)?.trim();
      const description = optString(parsed.description)?.trim() ?? "";
      const rights_mode = optString(parsed.rights_mode);
      if (!name) return undefined;
      if (!rights_mode || !(VALID_RIGHTS_MODES as readonly string[]).includes(rights_mode)) return undefined;
      const rbac = normalizeRbac(parsed.rbac);
      return {
        v: 1,
        kind: "create",
        name,
        description,
        rights_mode: rights_mode as ExuluRightsMode,
        ...(rbac ? { rbac } : {}),
        ...(enableOnAgent ? { enableOnAgent } : {}),
        ...(reviewed ? { reviewed } : {}),
      };
    }
    case "update": {
      const out: SkillDecision = { v: 1, kind: "update", ...(enableOnAgent ? { enableOnAgent } : {}), ...(reviewed ? { reviewed } : {}) };
      const label = optString(parsed.label);
      const description = optString(parsed.description);
      if (label !== undefined) out.label = label;
      if (description !== undefined) out.description = description;
      return out;
    }
    default:
      return undefined;
  }
}

/** Approved skill cards → decisions keyed by toolCallId, read from the assistant's parts. */
export function collectSkillDecisions(messages: UIMessage[]): Map<string, SkillDecision> {
  const out = new Map<string, SkillDecision>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of (message.parts ?? []) as unknown[]) {
      if (!isRecord(part) || typeof part.type !== "string" || !isSkillToolPartType(part.type)) continue;
      const approval = isRecord(part.approval) ? part.approval : undefined;
      if (!approval || approval.approved !== true) continue;
      const toolCallId = optString(part.toolCallId);
      const decision = parseSkillDecision(approval.reason);
      if (toolCallId && decision) out.set(toolCallId, decision);
    }
  }
  return out;
}

/** The Sidekick's tool that approves what waits on a skill's request actions (ee/sidekick/integration-tools.ts). */
export const INTEGRATION_DECIDE_TOOL_ID = "sidekick_integration_decide";

/** The decide tool's approval card: what it showed, action name to fingerprint. */
export type IntegrationReview = { v: 1; kind: "integration_review"; reviewed: ReviewedActions };

export function parseIntegrationReview(reason: unknown): IntegrationReview | undefined {
  if (typeof reason !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reason);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.v !== 1 || parsed.kind !== "integration_review") return undefined;
  const reviewed = parseReviewed(parsed.reviewed);
  return reviewed ? { v: 1, kind: "integration_review", reviewed } : undefined;
}

/**
 * Approved decide cards → what each card showed, keyed by toolCallId, read from the
 * assistant's parts (the approval's `reason`). The converter hands it to the tool after
 * the model's input, so the model cannot supply it.
 */
export function collectIntegrationReviews(messages: UIMessage[]): Map<string, IntegrationReview> {
  const out = new Map<string, IntegrationReview>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of (message.parts ?? []) as unknown[]) {
      if (!isRecord(part) || part.type !== `tool-${INTEGRATION_DECIDE_TOOL_ID}`) continue;
      const approval = isRecord(part.approval) ? part.approval : undefined;
      if (!approval || approval.approved !== true) continue;
      const toolCallId = optString(part.toolCallId);
      const review = parseIntegrationReview(approval.reason);
      if (toolCallId && review) out.set(toolCallId, review);
    }
  }
  return out;
}
