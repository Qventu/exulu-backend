/**
 * What a person reviewing a skill's request actions sees: per action the host, the
 * definition and each key's state, plus what still waits for whom. Shared by the
 * approval card's preview (GraphQL) and by the skill author tools' results.
 * Never carries a key value; only names and states.
 */
import type { User } from "@EXULU_TYPES/models/user";

import {
  approverRights,
  evaluateAction,
  loadApprovedHosts,
  parseApprovals,
  storedKeyNames,
  type ActionState,
  type SkillRequestApprovals,
} from "./approvals";
import { loadRequestActions, type SkillFileStore } from "./load";
import { fingerprintRequest, requestKeyNames, requestPath } from "./request";
import { parseActionsYaml, type RequestDefinition, type SkillAction } from "./schema";

/**
 * An action's state with what a card needs to show it: the fingerprint of the definition it
 * was evaluated from, the author's description, the URL's path as written (placeholders
 * unrendered, no query string) and whether it is a POST declared read-only (`changes_data:
 * false`: the one non-GET that runs unasked, so the reviewer is the only check that it
 * changes nothing). A key value can be in none of them.
 */
export type DisplayFields = { fingerprint: string; description: string; path: string; declaredReadOnly: boolean };
export type FingerprintedAction = ActionState & DisplayFields;

/** The display fields of one action; `description` is the author's text from actions.yaml. */
export const displayFields = (def: RequestDefinition, description: string): DisplayFields => ({
  fingerprint: fingerprintRequest(def),
  description,
  path: requestPath(def),
  declaredReadOnly: def.method.toUpperCase() === "POST" && !def.changesData,
});

export type RequestReview = {
  actions: FingerprintedAction[];
  approver: { hosts: boolean; keys: boolean };
  waiting: { hosts: string[]; keys: string[] };
};

const unique = (values: string[]): string[] => [...new Set(values)];

/** The request definitions of a parsed actions.yaml, by action name. */
export const requestDefinitions = (actions: Record<string, SkillAction>): Record<string, RequestDefinition> => {
  const defs: Record<string, RequestDefinition> = {};
  for (const [name, action] of Object.entries(actions)) if (action.kind === "request") defs[name] = action.request;
  return defs;
};

/**
 * The states with their display fields. A state without a definition (cannot happen for
 * states evaluated from `defs`) is passed on as it is rather than throwing.
 */
export const withDisplayFields = (
  states: ActionState[],
  defs: Record<string, RequestDefinition>,
  descriptions: Record<string, string>,
): FingerprintedAction[] =>
  states.map((a) => {
    const def = defs[a.action];
    return (def ? { ...a, ...displayFields(def, descriptions[a.action] ?? "") } : a) as FingerprintedAction;
  });

/** Pure: the review for states already computed. Null when there are no request actions. */
export const summarizeReview = (actions: FingerprintedAction[], user?: User): RequestReview | null => {
  if (actions.length === 0) return null;
  return {
    actions,
    approver: approverRights(user),
    waiting: {
      hosts: unique(actions.filter((a) => !a.hostApproved).map((a) => a.host)),
      keys: unique(actions.flatMap((a) => a.keys.filter((k) => !k.granted).map((k) => k.name))),
    },
  };
};

/** Plain-word blocks for a tool result: what is ready and what waits for whom. */
export const reviewSentences = (review: RequestReview): string[] => {
  const out: string[] = [];
  const ready = review.actions.filter((a) => a.ready).length;
  if (ready === 1) out.push("1 action is ready to use.");
  else if (ready > 1) out.push(`${ready} actions are ready to use.`);
  for (const host of review.waiting.hosts) out.push(`The address ${host} still needs a super admin's approval.`);
  for (const key of review.waiting.keys) out.push(`The key ${key} still needs to be granted by a person who may manage keys.`);
  const notStored = unique(review.actions.flatMap((a) => a.keys.filter((k) => !k.stored).map((k) => k.name)));
  for (const key of notStored) out.push(`The key ${key} has not been stored yet.`);
  for (const a of review.actions) {
    if (a.declaredReadOnly) out.push(`${a.action} is a POST declared read-only: check that it changes nothing.`);
  }
  return out;
};

/** The states of `defs` against stored approvals, the approved hosts and the stored keys. */
export const evaluateDefinitions = async (
  db: any,
  defs: Record<string, RequestDefinition>,
  approvals: SkillRequestApprovals,
): Promise<ActionState[]> => {
  const names = Object.keys(defs);
  if (names.length === 0) return [];
  const hosts = (await loadApprovedHosts(db)).map((h) => h.host);
  const stored = await storedKeyNames(db, unique(names.flatMap((n) => requestKeyNames(defs[n]!))));
  return names.map((n) => evaluateAction(n, defs[n]!, approvals, hosts, stored));
};

/**
 * The review a person would be asked to give. With `actionsYaml` (a file not saved
 * yet) that text is evaluated against the skill's stored approvals (none without a
 * skill); otherwise the current version's file is read from `store`. Null when there
 * are no request actions or the file cannot be used.
 */
export const buildRequestReview = async (
  db: any,
  input: { skillId?: string; actionsYaml?: string; approvals?: unknown; user?: User; store?: SkillFileStore },
): Promise<RequestReview | null> => {
  const skill = input.skillId ? await db.from("skills").where({ id: input.skillId }).first() : undefined;
  if (input.skillId && !skill) return null;
  const approvals = parseApprovals(input.approvals ?? skill?.request_approvals);
  let defs: Record<string, RequestDefinition> = {};
  const descriptions: Record<string, string> = {};
  if (input.actionsYaml !== undefined) {
    const parsed = parseActionsYaml(input.actionsYaml);
    if (!parsed.ok) return null;
    defs = requestDefinitions(parsed.actions);
    for (const [n, a] of Object.entries(parsed.actions)) if (a.kind === "request") descriptions[n] = a.description;
  } else if (skill && input.store) {
    const loaded = await loadRequestActions([skill], input.store);
    const entry = loaded[skill.name];
    if (entry) {
      defs = Object.fromEntries(Object.entries(entry.actions).map(([n, a]) => [n, a.request]));
      for (const [n, a] of Object.entries(entry.actions)) descriptions[n] = a.description;
    }
  }
  const states = await evaluateDefinitions(db, defs, approvals);
  return summarizeReview(withDisplayFields(states, defs, descriptions), input.user);
};
