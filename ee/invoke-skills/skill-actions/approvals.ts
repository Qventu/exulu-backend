/**
 * Approvals for a skill's request actions. Three things must hold before the backend may
 * send one: the host is approved (instance-wide, super admin), the definition is approved
 * (its fingerprint is recorded) and each stored key is granted for exactly that definition.
 *
 * The first half of this file is pure; the storage half below it runs in one transaction
 * with the skill row locked.
 */
import type { User } from "@EXULU_TYPES/models/user";
import { SKILL_REQUEST_HOSTS_KEY } from "@SRC/exulu/protected-config-keys";
import { canWriteVariables } from "@SRC/exulu/variable-rights";

import { fingerprintRequest, requestHost, requestKeyNames } from "./request";
import type { RequestDefinition } from "./schema";

export const REQUEST_HOSTS_KEY = SKILL_REQUEST_HOSTS_KEY;

export type Stamp = { by: string; at: string };
export type ApprovedHost = { host: string } & Stamp;
export type ActionApproval = { fingerprint: string; approved: Stamp; keys: Record<string, Stamp> };
export type SkillRequestApprovals = { actions: Record<string, ActionApproval>; asked?: Stamp };
export type KeyState = { name: string; granted: boolean; stored: boolean };
export type ActionState = {
  action: string;
  method: string;
  host: string;
  changesData: boolean;
  hostApproved: boolean;
  definitionApproved: boolean;
  keys: KeyState[];
  ready: boolean;
};

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Own-property write: a key named "__proto__" must stay data. */
const setOwn = <T>(target: Record<string, T>, key: string, value: T) => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
};

const parseJson = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const parseStamp = (v: unknown): Stamp | null =>
  isRecord(v) && typeof v.by === "string" && typeof v.at === "string" ? { by: v.by, at: v.at } : null;

/** Keeps the valid parts of a stored value (a JSON string or an object). Never throws. */
export const parseApprovals = (raw: unknown): SkillRequestApprovals => {
  const value = parseJson(raw);
  const out: SkillRequestApprovals = { actions: {} };
  if (!isRecord(value) || !isRecord(value.actions)) return out;
  for (const [name, entry] of Object.entries(value.actions)) {
    if (!isRecord(entry) || typeof entry.fingerprint !== "string") continue;
    const approved = parseStamp(entry.approved);
    if (!approved) continue;
    const keys: Record<string, Stamp> = {};
    if (isRecord(entry.keys)) {
      for (const [k, s] of Object.entries(entry.keys)) {
        const stamp = parseStamp(s);
        if (stamp) setOwn(keys, k, stamp);
      }
    }
    setOwn(out.actions, name, { fingerprint: entry.fingerprint, approved, keys });
  }
  const asked = parseStamp(value.asked);
  if (asked) out.asked = asked;
  return out;
};

const ownApproval = (approvals: SkillRequestApprovals, name: string): ActionApproval | undefined =>
  Object.hasOwn(approvals.actions, name) ? approvals.actions[name] : undefined;

/** Pure: the state of one action. `hosts` are approved host names; `storedKeyNames` the stored variables. */
export const evaluateAction = (
  name: string,
  def: RequestDefinition,
  approvals: SkillRequestApprovals,
  hosts: string[],
  storedKeyNames: string[],
): ActionState => {
  const host = requestHost(def);
  const approval = ownApproval(approvals, name);
  const definitionApproved = !!approval && approval.fingerprint === fingerprintRequest(def);
  const keys: KeyState[] = requestKeyNames(def).map((key) => ({
    name: key,
    granted: definitionApproved && Object.hasOwn(approval!.keys, key),
    stored: storedKeyNames.includes(key),
  }));
  const hostApproved = hosts.some((h) => h.toLowerCase() === host);
  return {
    action: name,
    method: def.method,
    host,
    changesData: def.changesData,
    hostApproved,
    definitionApproved,
    keys,
    ready: hostApproved && definitionApproved && keys.every((k) => k.granted && k.stored),
  };
};

export const approverRights = (user?: User): { hosts: boolean; keys: boolean } => ({
  hosts: !!user && user.super_admin === true,
  keys: canWriteVariables(user),
});

/**
 * Pure: applies one person's review. The definitions are approved for anyone; hosts and
 * keys only with the matching right. A changed fingerprint drops that action's grants;
 * actions no longer in `defs` lose their approval.
 */
export const reviewDefinitions = (
  current: SkillRequestApprovals,
  defs: Record<string, RequestDefinition>,
  hosts: string[],
  user: User,
  now: string,
): { approvals: SkillRequestApprovals; newHosts: string[] } => {
  const rights = approverRights(user);
  const stamp: Stamp = { by: String(user.id), at: now };
  const approvals: SkillRequestApprovals = { actions: {} };
  if (current.asked) approvals.asked = current.asked;
  const known = new Set(hosts.map((h) => h.toLowerCase()));
  const newHosts: string[] = [];
  for (const [name, def] of Object.entries(defs)) {
    const fingerprint = fingerprintRequest(def);
    const prev = ownApproval(current, name);
    const same = prev?.fingerprint === fingerprint;
    const keys: Record<string, Stamp> = {};
    if (same) for (const [k, s] of Object.entries(prev.keys)) setOwn(keys, k, s);
    if (rights.keys) {
      for (const k of requestKeyNames(def)) if (!Object.hasOwn(keys, k)) setOwn(keys, k, stamp);
    }
    setOwn(approvals.actions, name, { fingerprint, approved: same ? prev.approved : stamp, keys });
    if (rights.hosts) {
      const host = requestHost(def);
      if (!known.has(host)) {
        known.add(host);
        newHosts.push(host);
      }
    }
  }
  return { approvals, newHosts };
};

// ---- storage ---------------------------------------------------------------

const parseHosts = (raw: unknown): ApprovedHost[] => {
  const value = parseJson(raw);
  if (!isRecord(value) || !Array.isArray(value.hosts)) return [];
  const out: ApprovedHost[] = [];
  for (const h of value.hosts) {
    if (isRecord(h) && typeof h.host === "string" && typeof h.by === "string" && typeof h.at === "string") {
      out.push({ host: h.host.toLowerCase(), by: h.by, at: h.at });
    }
  }
  return out;
};

const hostsRow = (db: any) => db.from("platform_configurations").where({ config_key: REQUEST_HOSTS_KEY });

export const loadApprovedHosts = async (db: any): Promise<ApprovedHost[]> =>
  parseHosts((await hostsRow(db).first())?.config_value);

export const storedKeyNames = async (db: any, names: string[]): Promise<string[]> => {
  if (names.length === 0) return [];
  const rows: { name: string }[] = await db.from("variables").whereIn("name", names).select("name");
  return rows.map((r) => r.name);
};

/** Creates the hosts row if missing, then locks it; returns the hosts stored in it. */
const lockHosts = async (trx: any): Promise<ApprovedHost[]> => {
  await trx
    .from("platform_configurations")
    .insert({
      config_key: REQUEST_HOSTS_KEY,
      config_value: JSON.stringify({ hosts: [] }),
      description: "Hosts that skill request actions may call",
      rights_mode: "private",
    })
    .onConflict("config_key")
    .ignore();
  const row = await hostsRow(trx).forUpdate().first();
  return parseHosts(row?.config_value);
};

/** The row exists: lockHosts created it. */
const writeHosts = (trx: any, hosts: ApprovedHost[]) =>
  // Ownership is reset on every write: a row someone else created earlier is not theirs to edit.
  hostsRow(trx).update({ config_value: JSON.stringify({ hosts }), rights_mode: "private", created_by: null });

const lockSkill = async (trx: any, skillId: string) => {
  const skill = await trx.from("skills").where({ id: skillId }).forUpdate().first();
  if (!skill) throw new Error("skill not found");
  return skill;
};

const writeApprovals = (trx: any, skillId: string, approvals: SkillRequestApprovals) =>
  trx.from("skills").where({ id: skillId }).update({ request_approvals: JSON.stringify(approvals) });

/** The skill's definitions are not the ones the reviewer was shown. Nothing was written. */
export class ReviewChangedError extends Error {
  constructor() {
    super("This skill changed while you were looking at it. Review it again.");
    this.name = "ReviewChangedError";
  }
}

const matchesExpected = (defs: Record<string, RequestDefinition>, expected: Record<string, string>): boolean => {
  const names = Object.keys(defs);
  const shown = Object.keys(expected);
  return (
    names.length === shown.length &&
    names.every((n) => Object.hasOwn(expected, n) && expected[n] === fingerprintRequest(defs[n]!))
  );
};

/**
 * Applies one person's review of a skill's request actions and returns the resulting states.
 * With `expected` (action to fingerprint, as the reviewer saw it) the review is refused with
 * ReviewChangedError unless `defs` is exactly that set.
 *
 * `asked` (who asked for the approvals still missing) is kept while something waits, and
 * removed once everything is ready. With `stampAsked` the reviewer is stamped as the one who
 * asked when the review leaves something waiting (a save through the skill card).
 */
export const saveReview = async (
  db: any,
  input: {
    skillId: string;
    defs: Record<string, RequestDefinition>;
    user: User;
    expected?: Record<string, string>;
    stampAsked?: boolean;
  },
): Promise<ActionState[]> => {
  if (input.expected && !matchesExpected(input.defs, input.expected)) throw new ReviewChangedError();
  return db.transaction(async (trx: any) => {
    const skill = await lockSkill(trx, input.skillId);
    const now = new Date().toISOString();
    const rights = approverRights(input.user);
    // The hosts row is locked only when this review may change it.
    const hosts = rights.hosts ? await lockHosts(trx) : parseHosts((await hostsRow(trx).first())?.config_value);
    const { approvals, newHosts } = reviewDefinitions(
      parseApprovals(skill.request_approvals),
      input.defs,
      hosts.map((h) => h.host),
      input.user,
      now,
    );
    const hostsAfter = [...hosts, ...newHosts.map((host) => ({ host, by: String(input.user.id), at: now }))];
    const names = [...new Set(Object.values(input.defs).flatMap(requestKeyNames))];
    const stored = await storedKeyNames(trx, names);
    const states = Object.entries(input.defs).map(([name, def]) =>
      evaluateAction(name, def, approvals, hostsAfter.map((h) => h.host), stored),
    );
    if (states.every((s) => s.ready)) delete approvals.asked;
    else if (input.stampAsked) approvals.asked = { by: String(input.user.id), at: now };
    await writeApprovals(trx, input.skillId, approvals);
    if (newHosts.length > 0) await writeHosts(trx, hostsAfter);
    return states;
  });
};

/**
 * Stamps who asked for a skill's approvals when a save through the skill card left
 * something waiting without a review (the card did not show the actions, or showed
 * something else). The approvals themselves are kept as they are.
 */
export const markAsked = async (db: any, input: { skillId: string; user: User }): Promise<void> =>
  db.transaction(async (trx: any) => {
    const skill = await lockSkill(trx, input.skillId);
    const approvals = parseApprovals(skill.request_approvals);
    approvals.asked = { by: String(input.user.id), at: new Date().toISOString() };
    await writeApprovals(trx, input.skillId, approvals);
  });

/** Super admin only. Adds the hosts that are not approved yet, stamped with the person; returns the ones added. */
export const addApprovedHosts = async (db: any, hosts: string[], user: User): Promise<string[]> => {
  if (!approverRights(user).hosts) return [];
  const wanted = [...new Set(hosts.map((h) => h.trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0) return [];
  return db.transaction(async (trx: any) => {
    const current = await lockHosts(trx);
    const known = new Set(current.map((h) => h.host));
    const added = wanted.filter((h) => !known.has(h));
    if (added.length === 0) return [];
    const now = new Date().toISOString();
    await writeHosts(trx, [...current, ...added.map((host) => ({ host, by: String(user.id), at: now }))]);
    return added;
  });
};

/** Super admin only. True when the host was approved and is now removed. */
export const removeHost = async (db: any, host: string, user: User): Promise<boolean> => {
  if (!approverRights(user).hosts) return false;
  const wanted = host.toLowerCase();
  return db.transaction(async (trx: any) => {
    const hosts = await lockHosts(trx);
    const left = hosts.filter((h) => h.host !== wanted);
    if (left.length === hosts.length) return false;
    await writeHosts(trx, left);
    return true;
  });
};

/** Variables write only. True when a grant existed and is now removed. */
export const revokeKeyGrant = async (
  db: any,
  input: { skillId: string; action: string; key: string; user: User },
): Promise<boolean> => {
  if (!approverRights(input.user).keys) return false;
  return db.transaction(async (trx: any) => {
    const skill = await lockSkill(trx, input.skillId);
    const approvals = parseApprovals(skill.request_approvals);
    const approval = ownApproval(approvals, input.action);
    if (!approval || !Object.hasOwn(approval.keys, input.key)) return false;
    delete approval.keys[input.key];
    await writeApprovals(trx, input.skillId, approvals);
    return true;
  });
};
