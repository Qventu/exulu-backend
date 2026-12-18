import type { User } from "@EXULU_TYPES/models/user";

/**
 * What a non-super-admin may write when issuing or changing an API key.
 *
 * An API key is a `users` row of type "api". Super admins skip these issuer
 * rules (not `assertNoSuperAdminKey`, below). Everyone else is bounded so that a key
 * can never do more than its issuer:
 *
 *  - never `super_admin`;
 *  - role scope ("admin"): the issuer's own role, or any existing role when
 *    the issuer holds `users: "write"` — the right that already lets them
 *    assign roles to users, themselves included;
 *  - agents scope: only agents the issuer can read.
 *
 * Violations are refused, never silently corrected, so a client that asks
 * for more than it may have finds out.
 *
 * Pure: everything that needs the database comes in through `IssuerDeps`.
 */

export const API_KEY_CREATE_FIELDS = [
  "firstname",
  "name",
  "type",
  "apikey",
  "email",
  "role",
  "scope_mode",
  "agent_ids",
  "team",
  "project",
] as const;

export const API_KEY_UPDATE_FIELDS = [
  "firstname",
  "name",
  "team",
  "project",
  "role",
  "scope_mode",
  "agent_ids",
] as const;

export interface IssuerDeps {
  roleExists: (roleId: string) => Promise<boolean>;
  /** How many of these distinct agent ids the issuer can read. */
  countReadableAgents: (ids: string[]) => Promise<number>;
}

type Row = Record<string, unknown>;

const NOT_AUTHORIZED = "You are not authorized to manage API keys.";
const SCOPE_REQUIRED = 'scope_mode is required ("admin" or "agents").';

/** The hydrated role object, or undefined when auth left a bare id (or nothing). */
function hydratedRole(user: User | undefined): Record<string, unknown> | undefined {
  const role = (user as { role?: unknown } | undefined)?.role;
  return role && typeof role === "object" ? (role as Record<string, unknown>) : undefined;
}

/** A person (not a key, not a companion-forwarded request) acting for themselves. */
function isDirectHumanUser(user: User | undefined): user is User {
  return !!user && user.type !== "api" && user.via_companion !== true;
}

/** Human, hydrated role with api === "write". Super admins are handled by callers. */
export function canIssueApiKeys(user: User | undefined): boolean {
  return isDirectHumanUser(user) && hydratedRole(user)?.api === "write";
}

/** role.users === "write" on a hydrated role: may assign any role. */
export function canAssignRoles(user: User | undefined): boolean {
  return isDirectHumanUser(user) && hydratedRole(user)?.users === "write";
}

/** Editing and deleting existing keys: the api right, or the users right that covered it before. */
function canManageApiKeys(user: User | undefined): boolean {
  return canIssueApiKeys(user) || canAssignRoles(user);
}

/** A stored or submitted id as a string; anything that is not a plain id is no id. */
function asId(value: unknown): string | undefined {
  if (typeof value === "string") return value === "" ? undefined : value;
  if (typeof value === "number") return String(value);
  return undefined;
}

function ownRoleId(issuer: User): string | undefined {
  return asId(hydratedRole(issuer)?.id);
}

function ownTeamId(issuer: User): string | undefined {
  const team = (issuer as { team?: unknown }).team;
  return asId(team && typeof team === "object" ? (team as { id?: unknown }).id : team);
}

/**
 * `team` is not just a cost-attribution tag: a key's team is honoured by
 * every `rights_mode: "teams"` check, so a key in team B reads and writes
 * what is shared with team B. Without the right to manage users, an issuer
 * may only put a key in their own team (or none).
 */
function assertAssignableTeam(issuer: User, team: unknown) {
  if (team == null || team === "") return;
  if (asId(team) !== ownTeamId(issuer) && !canAssignRoles(issuer)) {
    throw new Error("You can only put an API key in your own team.");
  }
}

/** The Keys page stores `<bcrypt hash>/<name slug>`; auth splits on the last slash. */
function assertStoredKeyShape(apikey: unknown) {
  const slash = typeof apikey === "string" ? apikey.lastIndexOf("/") : -1;
  if (typeof apikey !== "string" || slash <= 0 || slash === apikey.length - 1) {
    throw new Error('apikey must have the form "<hash>/<name>".');
  }
}

/**
 * Users are looked up by email with no uniqueness constraint, so a key
 * carrying a person's address could shadow that person's row. Keys only ever
 * get the synthetic address the Keys page generates.
 */
const API_KEY_EMAIL_DOMAIN = "@exulu-api-user.com";
function assertSyntheticEmail(email: unknown) {
  if (typeof email !== "string" || !email.toLowerCase().endsWith(API_KEY_EMAIL_DOMAIN)) {
    throw new Error(`An API key's email must end with ${API_KEY_EMAIL_DOMAIN}.`);
  }
}

function assertAllowedFields(input: Row, allowed: readonly string[]) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw new Error(`Field "${key}" cannot be set on an API key by a non-super-admin.`);
    }
  }
}

function assertScope(value: unknown): "admin" | "agents" {
  if (value !== "admin" && value !== "agents") throw new Error(SCOPE_REQUIRED);
  return value;
}

/** Array or JSON-encoded array of non-empty string ids → distinct ids. */
function normalizeAgentIds(value: unknown): string[] {
  if (value == null) return [];
  let list: unknown = value;
  if (typeof value === "string") {
    try {
      list = JSON.parse(value);
    } catch {
      throw new Error("agent_ids must be a list of agent ids.");
    }
  }
  if (!Array.isArray(list) || list.some((id) => typeof id !== "string" || id.trim() === "")) {
    throw new Error("agent_ids must be a list of agent ids.");
  }
  return [...new Set(list as string[])];
}

async function assertReadableAgents(ids: string[], deps: IssuerDeps, requireSome: boolean) {
  if (ids.length === 0) {
    if (requireSome) throw new Error("An agents-scoped API key needs at least one agent.");
    return;
  }
  if ((await deps.countReadableAgents(ids)) !== ids.length) {
    throw new Error("API key can only be scoped to agents you have access to.");
  }
}

async function assertAssignableRole(issuer: User, roleId: string, deps: IssuerDeps) {
  if (roleId !== ownRoleId(issuer) && !canAssignRoles(issuer)) {
    throw new Error("You can only issue API keys with your own role.");
  }
  if (!(await deps.roleExists(roleId))) {
    throw new Error("Role not found.");
  }
}

/**
 * No API key is ever a super admin, whoever writes it: unlike the rules
 * above, this one binds super admins too. `existing` is the stored users row
 * (undefined for a create), `input` what the write would set; judged on the
 * row that would result, so promoting a stored key and turning a super-admin
 * person into a key are both refused. People may still be super admins.
 */
export function assertNoSuperAdminKey(existing: Row | undefined, input: Row): void {
  const result = { ...existing, ...input };
  if (result.type === "api" && result.super_admin === true) {
    throw new Error("An API key cannot be a super admin.");
  }
}

/**
 * A Platform key (type "api", scope_mode anything but "agents"; a stored key
 * without scope_mode acts as role scope) always acts with a role, since no
 * key is a super admin. Binds every caller, super admins included, and runs
 * after `prepareApiKeyCreate` has filled in an issuer's own role.
 *
 * Judged on the write, not on the stored row alone, so keys stored without a
 * role before this rule (former super-admin keys) stay editable: a write that
 * does not touch `role` passes. Refused are: creating a Platform key without
 * a role, explicitly clearing a Platform key's role, and turning a row into a
 * Platform key (a person into a key, an Agents key into a Platform key)
 * without a role. `existing` is the stored row, undefined for a create.
 */
export function assertPlatformKeyHasRole(existing: Row | undefined, input: Row): void {
  const result = { ...existing, ...input };
  const isPlatformKey = (row: Row | undefined): boolean => row?.type === "api" && row.scope_mode !== "agents";
  if (!isPlatformKey(result)) return;
  const noRole = (value: unknown): boolean => value == null || value === "";
  const setsRole = Object.prototype.hasOwnProperty.call(input, "role") && input.role !== undefined;
  const becomesPlatformKey = !existing || !isPlatformKey(existing);
  if ((setsRole && noRole(input.role)) || (becomesPlatformKey && noRole(result.role))) {
    throw new Error("An API key with role scope needs a role.");
  }
}

/** Returns the row to insert (super_admin: false, role resolved). Throws on any violation. */
export async function prepareApiKeyCreate(issuer: User, input: Row, deps: IssuerDeps): Promise<Row> {
  // Creating a person stays reserved for super admins; same message as before
  // so existing clients and docs keep matching.
  if (input.type !== "api") {
    throw new Error("You are not authorized to create users");
  }
  if (!canIssueApiKeys(issuer)) {
    throw new Error(NOT_AUTHORIZED);
  }

  const { super_admin: requestedSuperAdmin, ...rest } = input;
  // The Keys dialog has always sent the field; false/null asks for nothing.
  if (requestedSuperAdmin != null && requestedSuperAdmin !== false) {
    throw new Error('Field "super_admin" cannot be set on an API key by a non-super-admin.');
  }
  assertAllowedFields(rest, API_KEY_CREATE_FIELDS);
  assertStoredKeyShape(rest.apikey);
  assertSyntheticEmail(rest.email);
  assertAssignableTeam(issuer, rest.team);

  const scope = assertScope(rest.scope_mode);
  const result: Row = { ...rest, super_admin: false };

  if (scope === "agents") {
    const ids = normalizeAgentIds(rest.agent_ids);
    await assertReadableAgents(ids, deps, true);
    result.agent_ids = ids;
    // Role is ignored for agents-scoped keys; do not store one.
    delete result.role;
    return result;
  }

  const roleId = rest.role == null || rest.role === "" ? ownRoleId(issuer) : asId(rest.role);
  if (!roleId) throw new Error("An API key with role scope needs a role.");
  await assertAssignableRole(issuer, roleId, deps);
  result.role = roleId;
  return result;
}

/** `existing` is the stored users row. Returns the input to write. Throws on any violation. */
export async function prepareApiKeyUpdate(
  issuer: User,
  existing: Row,
  input: Row,
  deps: IssuerDeps,
): Promise<Row> {
  if (!canManageApiKeys(issuer)) {
    throw new Error(NOT_AUTHORIZED);
  }
  if (existing.super_admin === true) {
    throw new Error("Only super admins can change this key.");
  }
  assertAllowedFields(input, API_KEY_UPDATE_FIELDS);

  const has = (key: string) => Object.prototype.hasOwnProperty.call(input, key);
  const result: Row = { ...input };

  if (has("team")) assertAssignableTeam(issuer, input.team);

  if (has("scope_mode")) assertScope(input.scope_mode);
  // A key stored without scope_mode acts as role scope at request time.
  const scope = (has("scope_mode") ? input.scope_mode : existing.scope_mode) === "agents" ? "agents" : "admin";

  if (has("agent_ids") || (has("scope_mode") && scope === "agents")) {
    const ids = normalizeAgentIds(has("agent_ids") ? input.agent_ids : existing.agent_ids);
    await assertReadableAgents(ids, deps, scope === "agents");
    if (has("agent_ids")) result.agent_ids = ids;
  }

  if (scope === "admin" && (has("role") || has("scope_mode"))) {
    if (has("role") && (input.role == null || input.role === "")) {
      throw new Error("An API key with role scope needs a role.");
    }
    const stored = has("role") ? input.role : existing.role;
    const roleId = stored == null || stored === "" ? ownRoleId(issuer) : asId(stored);
    if (!roleId) throw new Error("An API key with role scope needs a role.");
    await assertAssignableRole(issuer, roleId, deps);
    if (stored == null || stored === "") result.role = roleId;
  } else if (has("role") && input.role != null && input.role !== "") {
    // Unused while the key is agents-scoped, but it would take effect on a
    // later scope switch, so it is held to the same rule now.
    const roleId = asId(input.role);
    if (!roleId) throw new Error("Role not found.");
    await assertAssignableRole(issuer, roleId, deps);
  }

  return result;
}

/** Throws unless the issuer may delete this stored key. */
export function assertApiKeyRemovable(issuer: User, existing: Row): void {
  if (!canManageApiKeys(issuer)) {
    throw new Error(NOT_AUTHORIZED);
  }
  if (existing.super_admin === true) {
    throw new Error("Only super admins can delete this key.");
  }
}
