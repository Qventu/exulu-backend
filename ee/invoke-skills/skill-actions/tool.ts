import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ExuluAgentToolConfig } from "@EXULU_TYPES/models/exulu-agent-tool-config";
import type { User } from "@EXULU_TYPES/models/user";
import { answeredApprovalToolCallIds } from "@SRC/exulu/approval-revalidation";
import { treatAsGuest } from "@SRC/exulu/public-surface";
import type { ExuluContext } from "@SRC/exulu/context";
import { ExuluTool } from "@SRC/exulu/tool";
import { findContextItems, readContextItem } from "@SRC/templates/tools/context-read-tools";
import { contextToolSegment } from "@SRC/templates/tools/context-write-tools";
import { ACTION_INPUTS_DIR, splitArtifactsBlock } from "../artifact-filter";
import type { SessionSandboxHandle } from "../create-sandbox";
import { ensureRealDirectory, removeEntryInside, writeFileInside } from "../safe-fs";
import {
  changingActionPhrase,
  describeActions,
  type LoadedRequestActions,
  type LoadedSkillActions,
  type RequestAction,
  type RequestSkillRef,
  reloadRequestAction,
  type SkillFileStore,
} from "./load";
import { fingerprintRequest } from "./request";
import { auditRefusal, sendRequestAction, type RequestOutcome, type SkillRequestAuditEvent } from "./request-sender";
import type { ActionInput, SkillAction } from "./schema";

export const RUN_SKILL_ACTION_TOOL_ID = "run_skill_action";

const TEXT_MAX_CHARS = 10_000;
const ITEMS_DEFAULT_LIMIT = 50;
const ITEMS_MAX_LIMIT = 500;
const ARGS_FILE_STEM = "args";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const listOrNone = (names: string[]) => (names.length ? names.join(", ") : "(none)");

/** The sentence a changing request action answers where nobody can approve it (channels, guest pages). */
export const NO_APPROVER_MESSAGE =
  "This action changes data in another system and cannot run here, because nobody can approve it.";

/**
 * Who may let a request action that changes data in another system run, decided by
 * the caller of the turn (never derived from other settings):
 *  - "ask": a person can answer an approval request and the flow can wait for it
 *    (the app's streaming chat for a signed-in person; a queued routine run that
 *    respects approvals, which has the waiting state),
 *  - "auto": the routine's own setting approves its tools automatically,
 *  - "refuse": nobody can answer (the default for every caller that passes nothing:
 *    eval runs, a direct routine run, the non-stream API, channels, guest pages,
 *    agent-as-tool). The action is refused, so nothing is left waiting.
 */
export type ChangingActions = "ask" | "auto" | "refuse";

/** The streaming chat: a signed-in person on the app can answer; a guest page or a request without a user cannot. */
export const changingActionsForChat = (
  req: { headers?: Record<string, unknown> } | undefined,
  user: { id?: unknown } | null | undefined,
): ChangingActions => (treatAsGuest(req, user) ? "refuse" : "ask");

/**
 * The mode a turn really has: the caller's choice, "refuse" when none was passed, and
 * "refuse" for "ask" on a guest request or without a user (nobody there can approve).
 * The converter gives the tool this mode and the system prompt describes it.
 */
export const effectiveChangingActions = (
  mode: ChangingActions | undefined,
  req: { headers?: Record<string, unknown> } | undefined,
  user: { id?: unknown } | null | undefined,
): ChangingActions => (mode === "ask" && treatAsGuest(req, user) ? "refuse" : (mode ?? "refuse"));

/** A routine run: unattended changes only by its own setting; asking only where the run can wait for the answer. */
export const changingActionsForRoutine = (p: {
  autoApproveTools: boolean;
  canWaitForApproval: boolean;
}): ChangingActions => (p.autoApproveTools ? "auto" : p.canWaitForApproval ? "ask" : "refuse");

/** The answer when the stored definition is no longer the one this turn loaded. */
export const CHANGED_MESSAGE =
  "This action was changed while this conversation was running. Ask again in a new message.";

/** The sender's outcome, plus "changed": the definition differs from the turn's, so nothing was sent. */
export type SendSkillRequestOutcome = RequestOutcome | { ok: false; reason: "changed"; message: string };

/** Sends one request action; the caller binds the database, the agent and the audit sink. */
export type SendSkillRequest = (args: {
  skill: RequestSkillRef;
  actionName: string;
  action: RequestAction;
  inputs: Record<string, string>;
  user?: User;
  /** The tool call's abort signal: a stopped chat stops the call. */
  signal?: AbortSignal;
}) => Promise<SendSkillRequestOutcome>;

/**
 * The sender the converter hands the tool. The turn's snapshot (skill row and
 * declaration loaded when the turn started, or when a routine flow started) is not
 * trusted for sending: right before each call the skill row is re-selected and its
 * current version's declaration re-read, and the request is evaluated and sent with
 * those, so a revoked approval or key grant, or a changed definition, applies at once.
 */
export const createFreshRequestSender = (deps: {
  getDb: () => Promise<any>;
  /** Absent without file storage: nothing can be re-read, so nothing is sent. */
  store: SkillFileStore | undefined;
  agent?: { id: string; name?: string };
  audit?: (event: SkillRequestAuditEvent) => void;
  send?: typeof sendRequestAction;
}): SendSkillRequest => async (args) => {
  // A refusal before sending names the turn's definition (the one the call was made for).
  const refused = (reason: "unavailable" | "changed") =>
    auditRefusal(deps.audit, {
      skill: args.skill,
      actionName: args.actionName,
      def: args.action?.request,
      reason,
      user: args.user,
      agent: deps.agent,
    });
  if (!deps.store) {
    refused("unavailable");
    return { ok: false, reason: "failed", message: "The skill's actions could not be read just now; try again later." };
  }
  const db = await deps.getDb();
  const fresh = await reloadRequestAction(db, deps.store, args.skill.id, args.actionName);
  if (!fresh.ok) {
    refused("unavailable");
    return { ok: false, reason: "failed", message: fresh.message };
  }
  // Whether this call asks or is refused was decided from the turn's definition
  // (its changesData). Anything else going out would bypass that decision, even if
  // the new definition is approved: send only the definition the turn loaded.
  if (fingerprintRequest(fresh.action.request) !== fingerprintRequest(args.action.request)) {
    refused("changed");
    return { ok: false, reason: "changed", message: CHANGED_MESSAGE };
  }
  return (deps.send ?? sendRequestAction)({
    db,
    skill: fresh.skill,
    actionName: args.actionName,
    action: fresh.action,
    inputs: args.inputs,
    user: args.user,
    agent: deps.agent,
    audit: deps.audit,
    ...(args.signal ? { signal: args.signal } : {}),
  });
};

/**
 * The actions the tool offers, by skill: script actions from the sandbox's pinned
 * declaration (a request action pinned there is dropped), request actions from
 * storage. With both for one name, the stored request action wins.
 */
const mergeActions = (loaded: LoadedSkillActions, requestActions: LoadedRequestActions): LoadedSkillActions => {
  const bySkill: LoadedSkillActions["bySkill"] = {};
  for (const [name, entry] of Object.entries(loaded.bySkill)) {
    const scripts: Record<string, SkillAction> = {};
    for (const [actionName, action] of Object.entries(entry.actions)) {
      if (action.kind === "run") scripts[actionName] = action;
    }
    bySkill[name] = { skillDir: entry.skillDir, actions: scripts };
  }
  for (const [name, entry] of Object.entries(requestActions)) {
    const existing = Object.hasOwn(bySkill, name) ? bySkill[name]! : { skillDir: "", actions: {} };
    bySkill[name] = { skillDir: existing.skillDir, actions: { ...existing.actions, ...entry.actions } };
  }
  return { bySkill, problems: loaded.problems };
};

/**
 * The text inputs of a request action, checked exactly as run_skill_action checks them:
 * an object keyed by declared input names (an unknown name is refused naming the allowed
 * ones), every declared input text, required ones present, each a string of at most
 * TEXT_MAX_CHARS characters. An absent optional input is left out. Messages are plain words.
 */
export const checkRequestInputs = (
  label: string,
  action: RequestAction,
  given: unknown,
): { ok: true; inputs: Record<string, string> } | { ok: false; message: string } => {
  const inputList = `Inputs of ${label}: ${listOrNone(Object.keys(action.inputs))}.`;
  const values = given === undefined || given === null ? {} : given;
  if (!isPlainObject(values)) return { ok: false, message: `inputs must be an object keyed by input name. ${inputList}` };
  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(action.inputs, key)) return { ok: false, message: `unknown input "${key}". ${inputList}` };
  }
  const inputs: Record<string, string> = {};
  for (const [name, input] of Object.entries(action.inputs)) {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (input.type !== "text") return { ok: false, message: `${label} declares a non-text input "${name}".` };
    if (value === undefined || value === null) {
      if (input.required) return { ok: false, message: `input "${name}" is required. ${inputList}` };
      continue; // an absent optional input is left out; the renderer drops its parts
    }
    if (typeof value !== "string") return { ok: false, message: `input "${name}" must be a string.` };
    if (value.length > TEXT_MAX_CHARS) {
      return { ok: false, message: `input "${name}" is ${value.length} characters long; the maximum is ${TEXT_MAX_CHARS}.` };
    }
    inputs[name] = value;
  }
  return { ok: true, inputs };
};

type Resolved =
  | { name: string; type: "item"; context: ExuluContext; input: ActionInput & { type: "item" }; ref: { id?: string; external_id?: string } }
  | { name: string; type: "items"; context: ExuluContext; input: ActionInput & { type: "items" }; where?: Record<string, unknown>; limit?: number }
  | { name: string; type: "text"; value: string };

/**
 * The one tool through which the agent starts a skill action (actions.yaml).
 *
 * Caller-supplied values never reach the shell: the command is exactly
 * `action.run` from the file. Ids, filters and text reach the script only as
 * files in a per-run directory (`$EXULU_INPUTS_DIR`), which the backend writes
 * itself with the link-refusing safe-fs helpers and removes when the command
 * ends, whatever the outcome. Every input is resolved before anything is
 * written or run; any refusal means nothing runs.
 */
export const createRunSkillActionTool = (deps: {
  /** The session sandbox; absent when the agent has none (script actions then never run). */
  handle?: Pick<SessionSandboxHandle, "sessionDir" | "runCommand">;
  /** Script actions, from the declarations the sandbox pinned. */
  loaded: LoadedSkillActions;
  /** Request actions, from storage (loadRequestActions). */
  requestActions?: LoadedRequestActions;
  /** Required when `requestActions` has any. */
  sendRequest?: SendSkillRequest;
  /** Who may let a changing request action run this turn; absent = "refuse". */
  changingActions?: ChangingActions;
  /** The request audit sink, for a call refused before it reaches the sender (no_approver). */
  audit?: (event: SkillRequestAuditEvent) => void;
  agent?: { id: string; name?: string };
  contexts: ExuluContext[];
  connectedContextIds: Set<string>;
  /** Cuts `text` to about `charLimit` characters (plus a truncation marker). */
  truncate: (text: string, kind: "stdout" | "stderr", charLimit: number) => string;
  /**
   * The generic tool-output guard's cap in characters (serialized result). The result is
   * kept under it, so the guard never collapses it to a preview that drops the links.
   */
  resultCharLimit: number;
}): ExuluTool => {
  const { handle, contexts, connectedContextIds, truncate, resultCharLimit } = deps;
  const changingActions: ChangingActions = deps.changingActions ?? "refuse";
  const requestActions = deps.requestActions ?? {};
  const hasRequestActions = Object.keys(requestActions).length > 0;
  // A request action in the pinned copy is never used: only the stored one is.
  const loaded = mergeActions(deps.loaded, requestActions);

  const REQUEST_SENTENCE =
    "A request action sends one request to another system and returns its status and answer; " +
    `an action that changes data there ${changingActionPhrase(changingActions)}. `;
  const description = handle
    ? "Run a declared action of a skill. The platform reads the knowledge-base items the action needs " +
      "with the current user's rights, hands them to the skill's script as files, runs the script in the " +
      "session sandbox and returns its exit code and output (files it creates come back as download links). " +
      (hasRequestActions ? REQUEST_SENTENCE : "") +
      "Pass ids, filters and text only in `inputs`. Item inputs take an id string or { external_id }; " +
      `items inputs take { where?, limit? } (default ${ITEMS_DEFAULT_LIMIT}, max ${ITEMS_MAX_LIMIT}); ` +
      `text inputs take a string (max ${TEXT_MAX_CHARS} characters). Available actions:\n` +
      describeActions(loaded, changingActions)
    : "Run a declared action of a skill. " +
      REQUEST_SENTENCE +
      `Pass the action's inputs by name in \`inputs\`; each takes a string (max ${TEXT_MAX_CHARS} characters). ` +
      "Available actions:\n" +
      describeActions(loaded, changingActions);

  /** The stored request action this input names, if it names one. Own properties only. */
  const requestActionOf = (input: unknown): RequestAction | undefined => {
    if (!isPlainObject(input)) return undefined;
    const { skill, action } = input;
    if (typeof skill !== "string" || typeof action !== "string") return undefined;
    if (!Object.hasOwn(requestActions, skill)) return undefined;
    const actions = requestActions[skill]!.actions;
    return Object.hasOwn(actions, action) ? actions[action] : undefined;
  };

  return new ExuluTool({
    id: RUN_SKILL_ACTION_TOOL_ID,
    name: RUN_SKILL_ACTION_TOOL_ID,
    category: "skills",
    description,
    type: "function",
    inputSchema: z.object({
      skill: z.string().describe("The skill's name, as listed in this description."),
      action: z.string().describe("The action's name within that skill."),
      inputs: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("The action's inputs by name, as listed in this description."),
    }),
    config: [],
    needsApproval: false,
    // Asks exactly for a request action that changes data, and only in mode "ask".
    // The answer depends only on the input and the turn's mode, so the SDK's
    // re-validation of an answered call gets the same answer; an answered call keeps
    // needing approval whatever happened since (approval-revalidation.ts).
    // "Allow for this chat" never applies to a function form.
    needsApprovalFn: async (input, { toolCallId, messages }) => {
      if (answeredApprovalToolCallIds(messages as any).has(toolCallId)) return true;
      if (changingActions !== "ask") return false;
      return requestActionOf(input)?.request.changesData === true;
    },
    execute: async (params: any, options?: { abortSignal?: unknown }) => {
      const refuse = (message: string) => ({ result: `Not run: ${message}` });
      const signal = options?.abortSignal instanceof AbortSignal ? options.abortSignal : undefined;
      const skillName = params?.skill;
      const actionName = params?.action;

      // ── Skill and action (own properties only: "__proto__" must not resolve) ──
      if (typeof skillName !== "string" || !Object.hasOwn(loaded.bySkill, skillName)) {
        return refuse(
          `unknown skill "${String(skillName)}". Available: ${listOrNone(Object.keys(loaded.bySkill))}.`,
        );
      }
      const skill = loaded.bySkill[skillName]!;
      if (typeof actionName !== "string" || !Object.hasOwn(skill.actions, actionName)) {
        return refuse(
          `unknown action "${String(actionName)}" for skill "${skillName}". Available: ${listOrNone(Object.keys(skill.actions))}.`,
        );
      }
      const action = skill.actions[actionName]!;
      const label = `${skillName} / ${actionName}`;
      if (action.kind === "request" && action.request.changesData && changingActions === "refuse") {
        auditRefusal(deps.audit, {
          skill: requestActions[skillName]!.skill,
          actionName,
          def: action.request,
          reason: "no_approver",
          user: params?.user,
          agent: deps.agent,
        });
        return { type: "skill_request_refused", reason: "no_approver", result: NO_APPROVER_MESSAGE };
      }
      if (action.kind === "run" && !handle) {
        return refuse(`${label} is a script action, which needs the session's file sandbox; it is not available here.`);
      }
      const declaredNames = Object.keys(action.inputs);
      const inputList = `Inputs of ${label}: ${listOrNone(declaredNames)}.`;

      // ── Input names ──
      const given = params?.inputs === undefined || params?.inputs === null ? {} : params.inputs;
      if (!isPlainObject(given)) {
        return refuse(`inputs must be an object keyed by input name. ${inputList}`);
      }
      for (const key of Object.keys(given)) {
        if (!Object.hasOwn(action.inputs, key)) {
          return refuse(`unknown input "${key}". ${inputList}`);
        }
      }

      // ── Request action: text inputs only, sent by the backend, never through the sandbox ──
      if (action.kind === "request") {
        const checked = checkRequestInputs(label, action, given);
        if (!checked.ok) return refuse(checked.message);
        if (!deps.sendRequest) return refuse(`${label} cannot be sent here.`);
        const outcome = await deps.sendRequest({
          skill: requestActions[skillName]!.skill,
          actionName,
          action,
          inputs: checked.inputs,
          user: params?.user,
          ...(signal ? { signal } : {}),
        });
        return outcome.ok
          ? {
              type: "skill_request_result",
              skill: skillName,
              action: actionName,
              status: outcome.status,
              truncated: outcome.truncated,
              result: outcome.text,
            }
          : { type: "skill_request_refused", reason: outcome.reason, result: outcome.message };
      }
      const runHandle = handle!;

      const argsInput = Object.hasOwn(action.inputs, ARGS_FILE_STEM) ? action.inputs[ARGS_FILE_STEM] : undefined;
      if (argsInput && argsInput.type !== "text") {
        return refuse(
          `${label} cannot run: its ${argsInput.type} input is named "${ARGS_FILE_STEM}", which collides with ` +
            `${ARGS_FILE_STEM}.json (the file of the text inputs). The skill's actions.yaml must rename it.`,
        );
      }

      // ── Shapes ──
      const resolved: Resolved[] = [];
      for (const [name, input] of Object.entries(action.inputs)) {
        const value = Object.hasOwn(given, name) ? given[name] : undefined;
        if (input.type === "text") {
          if (value === undefined || value === null) {
            if (input.required) return refuse(`input "${name}" is required. ${inputList}`);
            continue;
          }
          if (typeof value !== "string") return refuse(`input "${name}" must be a string.`);
          if (value.length > TEXT_MAX_CHARS) {
            return refuse(`input "${name}" is ${value.length} characters long; the maximum is ${TEXT_MAX_CHARS}.`);
          }
          resolved.push({ name, type: "text", value });
          continue;
        }

        const context = contexts.find((c) => c.id === input.context);
        if (!connectedContextIds.has(input.context) || !context) {
          return refuse(
            `input "${name}" reads the knowledge base "${input.context}", which is not connected to this agent.`,
          );
        }

        if (input.type === "item") {
          if (value === undefined || value === null) return refuse(`input "${name}" is required. ${inputList}`);
          if (typeof value === "string" && value.trim() !== "") {
            resolved.push({ name, type: "item", context, input, ref: { id: value } });
          } else if (
            isPlainObject(value) &&
            Object.keys(value).length === 1 &&
            typeof value.external_id === "string" &&
            value.external_id.trim() !== ""
          ) {
            resolved.push({ name, type: "item", context, input, ref: { external_id: value.external_id } });
          } else {
            return refuse(`input "${name}" must be an item id (a non-empty string) or { "external_id": "<id>" }.`);
          }
          continue;
        }

        // items
        if (value !== undefined && value !== null && !isPlainObject(value)) {
          return refuse(`input "${name}" must be { "where"?: {...}, "limit"?: number } or omitted.`);
        }
        const spec = (value ?? {}) as Record<string, unknown>;
        const surplus = Object.keys(spec).filter((k) => k !== "where" && k !== "limit");
        if (surplus.length) {
          return refuse(`input "${name}" has unknown key "${surplus[0]}"; it takes only "where" and "limit".`);
        }
        if (spec.where !== undefined && !isPlainObject(spec.where)) {
          return refuse(`input "${name}": "where" must be an object of field filters.`);
        }
        if (spec.limit !== undefined && !(typeof spec.limit === "number" && Number.isInteger(spec.limit) && spec.limit >= 1)) {
          return refuse(`input "${name}": "limit" must be a whole number of at least 1 (maximum ${ITEMS_MAX_LIMIT}).`);
        }
        // The yaml's fixed `where` is AND-ed with the caller's: one object,
        // and a field named by both is refused rather than letting one win.
        const fixed = input.where ?? {};
        const callerWhere = (spec.where ?? {}) as Record<string, unknown>;
        const clash = Object.keys(callerWhere).find((k) => Object.hasOwn(fixed, k));
        if (clash) {
          return refuse(
            `input "${name}": the field "${clash}" is already filtered by the action itself and cannot be filtered again.`,
          );
        }
        const where = { ...fixed, ...callerWhere };
        resolved.push({
          name,
          type: "items",
          context,
          input,
          where: Object.keys(where).length ? where : undefined,
          limit: spec.limit as number | undefined,
        });
      }

      // ── Read every input as the speaking user, before anything is written ──
      const caller = { user: params?.user, req: params?.req };
      const files: Array<{ file: string; content: unknown }> = [];
      const warnings: string[] = [];
      const textArgs: Record<string, string> = {};
      for (const r of resolved) {
        if (r.type === "text") {
          textArgs[r.name] = r.value;
          continue;
        }
        if (r.type === "item") {
          const outcome = await readContextItem(r.context, { ...r.ref, fields: r.input.fields }, caller);
          if (!outcome.ok) return refuse(`input "${r.name}": ${outcome.message}`);
          files.push({ file: `${r.name}.json`, content: outcome.item });
          continue;
        }
        const outcome = await findContextItems(
          r.context,
          { where: r.where, limit: r.limit ?? ITEMS_DEFAULT_LIMIT, maxLimit: ITEMS_MAX_LIMIT, fields: r.input.fields },
          caller,
        );
        if (!outcome.ok) return refuse(`input "${r.name}": ${outcome.message}`);
        files.push({
          file: `${r.name}.json`,
          content: { items: outcome.items, limit: outcome.limit, truncated: outcome.truncated },
        });
        if (outcome.truncated) warnings.push(`warning: input "${r.name}" was cut at ${outcome.limit} items`);
      }
      if (resolved.some((r) => r.type === "text")) {
        files.push({ file: `${ARGS_FILE_STEM}.json`, content: textArgs });
      }

      // ── Write, run, always clean up ──
      const sessionDir = runHandle.sessionDir;
      const runId = randomUUID();
      const runRelative = `${ACTION_INPUTS_DIR}/${runId}`;
      try {
        const parent = await ensureRealDirectory(sessionDir, ACTION_INPUTS_DIR);
        await mkdir(join(parent, runId), { mode: 0o700 });
        for (const { file, content } of files) {
          await writeFileInside(sessionDir, `${runRelative}/${file}`, JSON.stringify(content));
        }
        const outcome = await runHandle.runCommand(action.run, {
          extraEnv: {
            EXULU_INPUTS_DIR: join(sessionDir, runRelative),
            EXULU_SKILL_DIR: skill.skillDir,
          },
          timeoutMs: action.timeoutSeconds * 1000,
        });
        const fixed = [`exit_code: ${outcome.exitCode}`];
        if (outcome.timedOut) fixed.push(`timed out after ${action.timeoutSeconds}s`);
        fixed.push(...warnings);
        const { output, block } = splitArtifactsBlock(
          outcome.stdout ?? "",
          (outcome.artifacts ?? []).some((a) => a.url),
        );
        return {
          result: fitResult({
            fixed,
            stdout: output,
            artifactsBlock: block,
            stderr: outcome.stderr ?? "",
            truncate,
            limit: resultCharLimit,
          }),
        };
      } finally {
        await removeEntryInside(sessionDir, runRelative).catch((err) =>
          console.error(`[SKILLS] Could not remove the action inputs directory ${runRelative}:`, err),
        );
      }
    },
  });
};

/** Room left for JSON escaping estimates and rounding below the guard's cap. */
const RESULT_MARGIN_CHARS = 256;
const STDERR_SHARE = 0.3;

/**
 * Assembles the result text so that `{ result }`, serialized as the generic guard does,
 * stays under `limit`: the fixed lines and the artifacts block are kept whole, only the
 * script's own stdout and stderr are truncated, against budgets that sum to what is left.
 * Output that already fits is returned unchanged.
 */
export const fitResult = (p: {
  fixed: string[];
  stdout: string;
  artifactsBlock: string;
  stderr: string;
  truncate: (text: string, kind: "stdout" | "stderr", charLimit: number) => string;
  limit: number;
}): string => {
  const assemble = (out: string, err: string) =>
    [...p.fixed, `stdout:\n${out}${p.artifactsBlock}`, `stderr:\n${err}`].join("\n");
  // Measured as the guard measures: the serialized tool result.
  const size = (text: string) => JSON.stringify({ result: text }).length;
  const full = assemble(p.stdout, p.stderr);
  if (size(full) <= p.limit) return full;

  const room = p.limit - size(assemble("", "")) - RESULT_MARGIN_CHARS;
  if (room <= 0) return assemble("", ""); // the fixed lines and links alone fill the cap
  // Split the room; a stream shorter than its share hands the rest to the other one.
  let errBudget = Math.min(p.stderr.length, Math.floor(room * STDERR_SHARE));
  let outBudget = Math.min(p.stdout.length, room - errBudget);
  errBudget = Math.min(p.stderr.length, room - outBudget);
  for (let attempt = 0; attempt < 6; attempt++) {
    const out = p.stdout.length <= outBudget ? p.stdout : p.truncate(p.stdout, "stdout", Math.max(1, outBudget));
    const err = p.stderr.length <= errBudget ? p.stderr : p.truncate(p.stderr, "stderr", Math.max(1, errBudget));
    const text = assemble(out, err);
    const over = size(text) - p.limit;
    if (over <= 0) return text;
    // Truncation markers and JSON escaping (newlines, quotes) cost more than the raw
    // count; shrink the budgets of the streams being cut by the overshoot and try again.
    // A stream that fits whole keeps its budget, so it is never cut for nothing.
    const outCut = out !== p.stdout;
    const errCut = err !== p.stderr;
    const total = (outCut ? outBudget : 0) + (errCut ? errBudget : 0);
    const scale = Math.max(0, (total - over - RESULT_MARGIN_CHARS) / Math.max(1, total)) * 0.9;
    if (outCut) outBudget = Math.floor(outBudget * scale);
    if (errCut) errBudget = Math.floor(errBudget * scale);
  }
  return assemble("", "");
};

/**
 * The agentic search's `knowledge_bases` config as it stands BEFORE the audit
 * loop hydrates it, read with the same rules hydrateVariables applies to a
 * json option. Returns the context ids switched off, or null = unusable.
 * Only rows of type json or string carry their value inline; any other type
 * holding a `variable` is resolved from the variables table during hydration,
 * which has not happened yet here, so it counts as unusable.
 */
const disabledSearchContexts = (searchConfig: ExuluAgentToolConfig | undefined): Set<string> | null => {
  const row = Array.isArray(searchConfig?.config)
    ? searchConfig!.config.find((c) => c?.name === "knowledge_bases")
    : undefined;
  let raw: unknown;
  if (row?.variable) {
    if (row.type !== "json" && row.type !== "string") return null;
    raw = row.variable;
  } else {
    raw = row?.value;
  }
  if (raw === undefined || raw === null) return new Set();
  if (typeof raw === "string") {
    if (raw.trim() === "") return new Set();
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(raw)) return null;
  const disabled = new Set<string>();
  for (const [contextId, profile] of Object.entries(raw)) {
    if (!isPlainObject(profile)) return null;
    if (profile.enabled !== undefined && typeof profile.enabled !== "boolean") return null;
    if (profile.enabled === false) disabled.add(contextId);
  }
  return disabled;
};

/**
 * Which contexts a skill action may read this turn.
 *
 * Principle (design anti-goal): an action must not read a context the agent
 * could not read with its own tools in the same turn. So the set is exactly
 * what the agent's own tools reach:
 *  1. the contexts of its knowledge_base_editor config (they carry
 *     get/find/statistics tools), unless ALL THREE of a context's read tools
 *     (get_<ctx>_item, find_<ctx>_items, statistics_<ctx>_items) are disabled
 *     this turn — then its own tools cannot read it, whatever its write tools
 *     may do,
 *  2. when its configured agentic_context_search is active this turn: every
 *     context except those whose `knowledge_bases` entry has enabled === false,
 *  3. otherwise, when a project search was built for this turn: the contexts of
 *     the project's items (the set that search is handed).
 * The agent's memory context is never in the set.
 *
 * Two deliberate differences from the search pipeline:
 *  - Every context disabled → the search contributes nothing (the pipeline
 *    falls back to searching all of them).
 *  - A `knowledge_bases` value present but not usable as an object of
 *    profiles → the search contributes nothing (fail closed; the pipeline
 *    falls back to defaults = everything). Absent or empty means "all enabled".
 */
export const deriveConnectedContextIds = (args: {
  /** Every context available this turn (the `contexts` argument of the conversion). */
  contextIds: string[];
  memoryContextId?: string;
  /** Contexts of the agent's knowledge_base_editor config (already limited to existing contexts). */
  editorContextIds: string[];
  /** Tool ids disabled for this turn; an editor context whose three read tools are all in it does not count. */
  disabledToolIds?: ReadonlySet<string>;
  /** Present when the agent's own agentic_context_search is active this turn; its raw agent tool config entry. */
  agenticSearch?: { config?: ExuluAgentToolConfig };
  /** Contexts handed to the project search, when that search (not the agent's own) was built. */
  projectSearchContextIds?: string[];
}): Set<string> => {
  const ids = new Set<string>();
  for (const id of args.editorContextIds) {
    const segment = contextToolSegment({ id });
    const readToolIds = [`get_${segment}_item`, `find_${segment}_items`, `statistics_${segment}_items`];
    if (readToolIds.some((toolId) => !args.disabledToolIds?.has(toolId))) ids.add(id);
  }
  if (args.agenticSearch) {
    const disabled = disabledSearchContexts(args.agenticSearch.config);
    if (disabled) {
      for (const id of args.contextIds) if (!disabled.has(id)) ids.add(id);
    }
  } else if (args.projectSearchContextIds) {
    for (const id of args.projectSearchContextIds) ids.add(id);
  }
  if (args.memoryContextId) ids.delete(args.memoryContextId);
  return ids;
};
