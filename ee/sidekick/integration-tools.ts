/**
 * The Sidekick's tools for a skill's request actions (HTTPS calls the backend sends with a
 * stored key): what is waiting for approval, a decision by the right person (behind an
 * approval card), and one read-only test call. A key's value is never read here: the
 * outputs carry key NAMES and states only.
 */
import { z } from "zod";

import type { User } from "@EXULU_TYPES/models/user";
import { connectorStore, waitsFor } from "@EE/connectors/store";
import type { ConnectorWaitsFor } from "@EE/connectors/types";
import {
  approverRights,
  loadApprovedHosts,
  parseApprovals,
  ReviewChangedError,
  saveReview,
  type ActionState,
  type Stamp,
} from "@EE/invoke-skills/skill-actions/approvals";
import {
  loadRequestActions,
  reloadRequestAction,
  s3SkillFileStore,
  type RequestAction,
  type SkillFileStore,
} from "@EE/invoke-skills/skill-actions/load";
import { fingerprintRequest } from "@EE/invoke-skills/skill-actions/request";
import type { guardedFetch } from "@SRC/exulu/net/guarded-fetch";
import { auditRefusal, sendRequestAction, type SkillRequestAuditEvent } from "@EE/invoke-skills/skill-actions/request-sender";
import {
  evaluateDefinitions,
  reviewSentences,
  summarizeReview,
  withDisplayFields,
  type RequestReview,
} from "@EE/invoke-skills/skill-actions/review-summary";
import { checkRequestInputs, RUN_SKILL_ACTION_TOOL_ID } from "@EE/invoke-skills/skill-actions/tool";
import type { ExuluConfig } from "@SRC/exulu/app/index";
import { buildSkillRequestEvent } from "@SRC/exulu/audit/emitters/skill-request";
import { getAuditLogger } from "@SRC/exulu/audit/logger";
import { INTEGRATION_DECIDE_TOOL_ID, type IntegrationReview } from "@SRC/exulu/skills/decisions";
import { ExuluTool } from "@SRC/exulu/tool";
import { postgresClient } from "@SRC/postgres/client";
import { canAccessSkill, filterReadableSkills, resolveSkillByName } from "@SRC/skills/skill-access";

import { whoCanApprove } from "./connector-tools";
import { opError, opNoAccess } from "./op-output";

export type SidekickIntegrationOutput =
  | {
      type: "sidekick_integration_requests";
      skills: Array<{
        skill: { id: string; name: string; version: number };
        actions: ActionState[];
        /** Each action's current fingerprint: the approval is bound to these. */
        fingerprints: Record<string, string>;
        asked?: Stamp;
        can_decide: { hosts: boolean; keys: boolean };
      }>;
      /** Connectors that wait for someone, with what they wait for and who can do it. */
      connectors: Array<{ id: string; name: string; url: string; waitsFor: ConnectorWaitsFor[]; whoCanApprove: string }>;
      result: string;
    }
  | {
      type: "sidekick_changed";
      action: "updated";
      resource: { type: "skill"; id: string; label: string };
      changed: Array<"hosts" | "keys" | "definitions">;
      requests: RequestReview;
      result: string;
    }
  | { type: "sidekick_unchanged"; result: string }
  | { type: "sidekick_changed_meanwhile"; result: string }
  | { type: "sidekick_integration_test"; status: number; truncated: boolean; result: string }
  | { type: "sidekick_no_access"; result: string }
  | { type: "sidekick_error"; result: string };

export type SidekickIntegrationDeps = {
  user?: User;
  config?: ExuluConfig;
  getDb?: () => Promise<any>;
  store?: SkillFileStore;
  /** A test seam: the fetch the test call uses. */
  fetchImpl?: typeof guardedFetch;
};

const NO_ACCESS = "You cannot approve this. A super admin can approve new addresses; a person who may manage keys can grant keys.";
const NOT_FOUND = "No skill with that name or id was found.";
const CHANGED = "This skill changed after it was shown. Look at it again before approving.";
const NO_STORAGE = "File storage is not set up on this instance, so the actions of a skill cannot be read.";
const UNREADABLE = "The actions of this skill could not be read right now. Try again.";
const NOT_FROM_CARD =
  "This approval did not come from the review card, so nothing was approved. Ask again and approve on the card.";
const UUID = /^[0-9a-f-]{36}$/i;
/** The list reads at most this many skills' action files at a time. */
const LIST_READ_BATCH = 8;

/** Server-side trace of a failed tool: the tool and the kind of error only, never a message or payload. */
const logFailure = (tool: string, e: unknown): void => {
  console.error(`[SIDEKICK] ${tool} failed: ${e instanceof Error ? e.name : "unknown error"}`);
};

const canApproveSomething = (user?: User): boolean => {
  const rights = approverRights(user);
  return rights.hosts || rights.keys;
};

/** The parsed definition already applies the rule: GET never changes data, POST by default, the rest always. */
const changesData = (action: RequestAction): boolean => action.request.changesData;

const decideSchema = z.object({
  skill: z.string().min(1).describe("The skill's name or id."),
  decision: z.enum(["allow", "deny"]).describe("allow approves what you may approve; deny changes nothing."),
  fingerprints: z
    .record(z.string(), z.string())
    .describe("Copy the `fingerprints` of this skill from sidekick_integration_requests, unchanged. The card shows the actions they name."),
});
/**
 * `integrationReview` is set by the converter from the approved card (what it showed),
 * after the model's input, so the model cannot supply it. The model's `fingerprints` only
 * tell the card what to show; the review is bound to what the card reports it showed.
 */
type DecideInput = z.infer<typeof decideSchema> & { integrationReview?: IntegrationReview };

const testSchema = z.object({
  skill: z.string().min(1).describe("The skill's name or id."),
  action: z.string().min(1).describe("The name of one of the skill's request actions."),
  inputs: z.record(z.string(), z.string()).optional().describe("Values for the action's inputs."),
});
type TestInput = z.infer<typeof testSchema>;

export const createSidekickIntegrationTools = (deps: SidekickIntegrationDeps): ExuluTool[] => {
  const user = deps.user;
  const getDb = deps.getDb ?? (async () => (await postgresClient()).db);
  const store: SkillFileStore | undefined = deps.store ?? (deps.config?.fileUploads ? s3SkillFileStore(deps.config) : undefined);

  /** A skill by exact id, else by exact name (names are unique). */
  const findSkill = async (db: any, ref: string): Promise<any | null> => {
    const value = String(ref ?? "").trim();
    if (!value) return null;
    const byId = UUID.test(value) ? await db("skills").where({ id: value }).first() : null;
    return byId ?? (await resolveSkillByName(db, value));
  };

  /** One skill's request definitions, read fresh from storage. */
  const currentActions = async (row: any): Promise<Record<string, RequestAction> | "unreadable"> => {
    const unreadable: string[] = [];
    const loaded = await loadRequestActions([row], store as SkillFileStore, { unreadable });
    return unreadable.length > 0 ? "unreadable" : (loaded[row.name]?.actions ?? {});
  };

  /** Connectors that are not ready yet. A failure here must not hide the skills. */
  const waitingConnectors = async (
    db: any,
  ): Promise<Array<{ id: string; name: string; url: string; waitsFor: ConnectorWaitsFor[]; whoCanApprove: string }>> => {
    try {
      const approved = (await loadApprovedHosts(db)).map((h) => h.host);
      return (await connectorStore.list(db))
        .map((c) => ({ c, waits: waitsFor(c, approved) }))
        .filter(({ waits }) => waits.length > 0)
        .map(({ c, waits }) => ({ id: c.id, name: c.name, url: c.url, waitsFor: waits, whoCanApprove: whoCanApprove(waits, approverRights(user)) }));
    } catch (e) {
      logFailure("sidekick_integration_requests", e);
      return [];
    }
  };

  const connectorSentenceOf = (connectors: Awaited<ReturnType<typeof waitingConnectors>>): string =>
    connectors.length
      ? `${connectors.length === 1 ? "1 connector waits" : `${connectors.length} connectors wait`} for someone: ${connectors
          .map((c) => `${c.name} (${c.whoCanApprove})`)
          .join(" ")}`
      : "";

  const listTool = new ExuluTool({
    id: "sidekick_integration_requests",
    name: "sidekick_integration_requests",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: false,
    description:
      "List the skills you may read whose request actions (calls to another system with a stored key) are not ready to use yet, with what each one waits for and who can approve it. Also lists the connectors (remote servers each person signs in to) that wait for someone, with who can do the next step. Use it when asked what is waiting for approval, and before sidekick_integration_decide: pass that skill's `fingerprints` on unchanged.",
    inputSchema: z.object({}),
    execute: async (): Promise<SidekickIntegrationOutput> => {
      try {
        const db = await getDb();
        // Connectors need no file storage: without it they are still listed, and the note covers the skills.
        if (!store) {
          const connectors = await waitingConnectors(db);
          return {
            type: "sidekick_integration_requests",
            skills: [],
            connectors,
            result: [connectorSentenceOf(connectors), NO_STORAGE].filter(Boolean).join(" "),
          };
        }
        const all: any[] = await db("skills").select("*");
        const readable = await filterReadableSkills(db, all, user);
        const unreadable: string[] = [];
        const loaded: Awaited<ReturnType<typeof loadRequestActions>> = {};
        for (let i = 0; i < readable.length; i += LIST_READ_BATCH) {
          Object.assign(loaded, await loadRequestActions(readable.slice(i, i + LIST_READ_BATCH), store, { unreadable }));
        }
        const rights = approverRights(user);
        const skills: Array<Extract<SidekickIntegrationOutput, { type: "sidekick_integration_requests" }>["skills"][number]> = [];
        for (const row of readable) {
          const entry = loaded[row.name];
          if (!entry) continue;
          const approvals = parseApprovals(row.request_approvals);
          const defs = Object.fromEntries(Object.entries(entry.actions).map(([n, a]) => [n, a.request]));
          const actions = await evaluateDefinitions(db, defs, approvals);
          if (actions.every((a) => a.ready)) continue;
          skills.push({
            skill: { id: row.id, name: row.name, version: entry.skill.version },
            actions,
            fingerprints: Object.fromEntries(Object.entries(defs).map(([n, d]) => [n, fingerprintRequest(d)])),
            ...(approvals.asked ? { asked: approvals.asked } : {}),
            can_decide: rights,
          });
        }
        const connectors = await waitingConnectors(db);
        const waiting = skills.length
          ? `${skills.length === 1 ? "1 skill has" : `${skills.length} skills have`} actions that are not ready yet: ${skills
              .map((s) => s.skill.name)
              .join(", ")}.`
          : connectors.length
            ? ""
            : "Nothing is waiting: every action of the skills you can read is ready to use, or no skill has actions yet.";
        const base = [waiting, connectorSentenceOf(connectors)].filter(Boolean).join(" ");
        const result = unreadable.length
          ? `${base} The actions of these skills could not be read right now: ${unreadable.join(", ")}.`
          : base;
        return { type: "sidekick_integration_requests", skills, connectors, result };
      } catch (e) {
        logFailure("sidekick_integration_requests", e);
        return opError("The skills could not be checked. Try again in a moment.");
      }
    },
  });

  const decideTool = new ExuluTool({
    id: INTEGRATION_DECIDE_TOOL_ID,
    name: INTEGRATION_DECIDE_TOOL_ID,
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    // From the user's rights alone, never from the input: the answer is the same when the
    // answered call is re-validated (approval-revalidation.ts). Without a right to approve
    // anything there is no card and execute answers sidekick_no_access.
    needsApprovalFn: async () => canApproveSomething(user),
    description:
      "Approve (decision allow) or turn down (deny) what waits on a skill's request actions. Approving applies only what the person may approve: a super admin approves new addresses, a person who may manage keys grants keys, and the definition is approved either way. Every approval is confirmed on a card. Take the skill and its `fingerprints` from sidekick_integration_requests; if the skill changed since, nothing is approved.",
    inputSchema: decideSchema,
    execute: async (params: DecideInput): Promise<SidekickIntegrationOutput> => {
      if (!canApproveSomething(user)) return opNoAccess(NO_ACCESS);
      if (!store) return opError(NO_STORAGE);
      try {
        const db = await getDb();
        const row = await findSkill(db, params.skill);
        if (!row || !(await canAccessSkill(db, row, "read", user))) return opError(NOT_FOUND);
        if (params.decision === "deny") {
          return { type: "sidekick_unchanged", result: `Nothing was approved. "${row.name}" stays as it was.` };
        }
        const shown =
          params.integrationReview?.kind === "integration_review" ? params.integrationReview.reviewed : undefined;
        if (!shown) return opError(NOT_FROM_CARD);
        const found = await currentActions(row);
        if (found === "unreadable") return opError(UNREADABLE);
        const requests = found;
        const defs = Object.fromEntries(Object.entries(requests).map(([n, a]) => [n, a.request]));
        if (Object.keys(defs).length === 0) return opError(`"${row.name}" has no request actions to approve.`);
        const before = await evaluateDefinitions(db, defs, parseApprovals(row.request_approvals));
        let after: ActionState[];
        try {
          after = await saveReview(db, { skillId: row.id, defs, user: user as User, expected: shown });
        } catch (e) {
          if (e instanceof ReviewChangedError) return { type: "sidekick_changed_meanwhile", result: CHANGED };
          throw e;
        }
        const was = (a: ActionState) => before.find((b) => b.action === a.action);
        const changed: Array<"hosts" | "keys" | "definitions"> = [];
        if (after.some((a) => a.hostApproved && !was(a)?.hostApproved)) changed.push("hosts");
        const grants = (s?: ActionState) => s?.keys.filter((k) => k.granted).length ?? 0;
        if (after.some((a) => grants(a) > grants(was(a)))) changed.push("keys");
        if (after.some((a) => a.definitionApproved && !was(a)?.definitionApproved)) changed.push("definitions");
        const review = summarizeReview(
          withDisplayFields(
            after,
            defs,
            Object.fromEntries(Object.entries(requests).map(([n, a]) => [n, a.description])),
          ),
          user,
        ) as RequestReview;
        const sentences = reviewSentences(review);
        if (changed.length === 0) {
          return {
            type: "sidekick_unchanged",
            result: ["There was nothing you could approve here.", ...sentences].join(" "),
          };
        }
        return {
          type: "sidekick_changed",
          action: "updated",
          resource: { type: "skill", id: row.id, label: row.name },
          changed,
          requests: review,
          result: [`The actions of "${row.name}" were reviewed.`, ...sentences].join(" "),
        };
      } catch (e) {
        logFailure("sidekick_integration_decide", e);
        return opError("The approval could not be saved. Nothing was changed; try again in a moment.");
      }
    },
  });

  const testTool = new ExuluTool({
    id: "sidekick_integration_test",
    name: "sidekick_integration_test",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: false,
    description:
      "Make one test call of a skill's request action and show what came back. Only read-only actions can be tested this way, only for a skill the person may edit, and only once the action is approved. Never put a key into the inputs; the stored key is added by the backend.",
    inputSchema: testSchema,
    execute: async (params: TestInput, options?: { abortSignal?: unknown }): Promise<SidekickIntegrationOutput> => {
      if (!store) return opError(NO_STORAGE);
      try {
        const db = await getDb();
        const row = await findSkill(db, params.skill);
        if (!row || !(await canAccessSkill(db, row, "read", user))) return opError(NOT_FOUND);
        if (!(await canAccessSkill(db, row, "write", user))) {
          return opNoAccess("You need to be allowed to edit this skill to test its actions.");
        }
        // Gated and shaped like the run_skill_action tool's own audit.
        const logger = deps.config ? getAuditLogger(deps.config) : undefined;
        const audit =
          logger && logger.shouldAuditTool(RUN_SKILL_ACTION_TOOL_ID)
            ? (event: SkillRequestAuditEvent) => logger.record(buildSkillRequestEvent(event))
            : undefined;
        const fresh = await reloadRequestAction(db, store, row.id, params.action);
        if (!fresh.ok) {
          auditRefusal(audit, {
            skill: { id: row.id, name: row.name, version: row.current_version || 1 },
            actionName: params.action,
            reason: "unavailable",
            user,
          });
          return opError(fresh.message);
        }
        const refused = (reason: "changes_data" | "bad_input") =>
          auditRefusal(audit, { skill: fresh.skill, actionName: params.action, def: fresh.action.request, reason, user });
        if (changesData(fresh.action)) {
          refused("changes_data");
          return opError("Only read-only actions can be tested this way.");
        }
        const checked = checkRequestInputs(`${fresh.skill.name} / ${params.action}`, fresh.action, params.inputs);
        if (!checked.ok) {
          refused("bad_input");
          return opError(`Not sent: ${checked.message}`);
        }
        const signal = options?.abortSignal instanceof AbortSignal ? options.abortSignal : undefined;
        const outcome = await sendRequestAction({
          db,
          skill: fresh.skill,
          actionName: params.action,
          action: fresh.action,
          inputs: checked.inputs,
          fetchImpl: deps.fetchImpl,
          user,
          agent: undefined,
          audit,
          ...(signal ? { signal } : {}),
        });
        if (!outcome.ok) return opError(outcome.message);
        return {
          type: "sidekick_integration_test",
          status: outcome.status,
          truncated: outcome.truncated,
          result: `The test call answered with status ${outcome.status}${outcome.truncated ? " (the answer was cut short)" : ""}.\n\n${outcome.text}`,
        };
      } catch (e) {
        logFailure("sidekick_integration_test", e);
        return opError("The test call could not be made. Try again in a moment.");
      }
    },
  });

  return [listTool, decideTool, testTool];
};
