import bcrypt from "bcryptjs";
import type { Knex } from "knex";

export type ShareAuthMode = "public" | "password" | "regular";

export type CreateShareInput = {
  s3key?: string;
  name?: string;
  auth_mode?: string;
  password?: string;
  expires_at?: string | null;
  content_type?: string | null;
  agent_slots?: unknown;
  external_access?: unknown;
};

/** Strip a leading bucket segment so we always store/serve the bare object key. */
export const normalizeS3Key = (key: string, bucket: string): string => {
  const segments = key
    .split("/")
    .filter((s, i) => !(i === 0 && s === "")) // tolerate a leading slash
    .map((s) => decodeURIComponent(s));
  if (segments[0] === bucket) segments.shift();
  return segments.join("/");
};

export const isHtmlKey = (key: string): boolean => /\.html?$/i.test(key);

/** Basename, minus the `<id>_EXULU_` upload prefix used by the file picker. */
export const deriveFilename = (key: string): string => {
  const base = key.split("/").pop() ?? key;
  return base.split("_EXULU_").pop() ?? base;
};

export const slugifyShareName = (input: string): string =>
  deriveFilename(input)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");

export const isExpired = (
  expiresAt: string | Date | null | undefined,
  now: Date,
): boolean => {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() <= now.getTime();
};

export const validateCreateInput = (
  input: CreateShareInput,
  now: Date,
): { ok: true } | { ok: false; message: string } => {
  // A `grant_viewer_identity` rejection stood here, guarding a per-row grant
  // that no longer exists: `auth_mode: "regular"` is the viewer-identity
  // capability now, and `auth_mode` is validated below like any other field.
  if (!input.s3key) return { ok: false, message: "s3key is required." };
  if (!input.name) return { ok: false, message: "name is required." };
  const mode = input.auth_mode;
  if (mode !== "public" && mode !== "password" && mode !== "regular") {
    return { ok: false, message: "auth_mode must be public, password, or regular." };
  }
  if (mode === "password" && !input.password) {
    return { ok: false, message: "A password is required for password mode." };
  }
  if (input.expires_at && Number.isNaN(new Date(input.expires_at).getTime())) {
    return { ok: false, message: "expires_at is not a valid date." };
  }
  if (input.expires_at && isExpired(input.expires_at, now)) {
    return { ok: false, message: "expires_at must be in the future." };
  }
  return { ok: true };
};

export type UpdateShareInput = {
  name?: string;
  /** Re-point the share at another stored object (normalised by the route; must be the caller's own upload). */
  s3key?: string;
  content_type?: string | null;
  auth_mode?: string;
  password?: string;
  expires_at?: string | null;
  rights_mode?: string;
  rbac?: unknown;
  agent_slots?: unknown;
  external_access?: unknown;
};

/** Agent ids are Postgres UUIDs. Reject malformed input before a lookup. */
export const isAgentId = (id: unknown): id is string =>
  typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);

/** One agent bound to a named slot on an artifact's panel. */
export type AgentSlot = { key: string; agentId: string };

/**
 * Validates and normalises an `agent_slots` payload. Returns only `key` and
 * `agentId` (unknown properties dropped, keys trimmed) so the caller never
 * persists whatever shape the client happened to send — the same reason
 * `planShareUpdate` slugifies `name` rather than storing it verbatim. Keys
 * must be unique: a panel button binds to a slot by key, so a duplicate
 * would be ambiguous.
 */
export const validateAgentSlots = (
  value: unknown,
): { ok: true; slots: AgentSlot[] } | { ok: false; message: string } => {
  if (!Array.isArray(value)) {
    return { ok: false, message: "agent_slots must be an array." };
  }
  const slots: AgentSlot[] = [];
  const seenKeys = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) {
      return { ok: false, message: "Each agent slot must be an object." };
    }
    const { key, agentId } = entry as Record<string, unknown>;
    if (typeof key !== "string" || !key.trim()) {
      return { ok: false, message: "Each agent slot needs a non-empty key." };
    }
    if (typeof agentId !== "string" || !agentId.trim()) {
      return { ok: false, message: "Each agent slot needs a non-empty agentId." };
    }
    const trimmedKey = key.trim();
    if (seenKeys.has(trimmedKey)) {
      return { ok: false, message: "agent_slots keys must be unique." };
    }
    seenKeys.add(trimmedKey);
    slots.push({ key: trimmedKey, agentId });
  }
  return { ok: true, slots };
};

/**
 * Coerces a stored `agent_slots` column into a list, for READERS.
 *
 * Defensive on purpose. `agent_slots` is a `jsonb` column, and the write
 * path once handed knex a raw JS array: knex's `prepBindings` is the
 * identity function for pg, so node-postgres serialised it as a POSTGRES
 * ARRAY LITERAL rather than JSON — `[]` became the perfectly valid JSON
 * *object* `{}`. Any database that took a sharing save during that window
 * holds `{}` here, and every reader of this column types it as `AgentSlot[]`
 * and then calls `.some`/`.map` on it: the sharing dialog threw on reopen,
 * the panel never appeared, and the next save round-tripped `{}` back as the
 * request body and was rejected 400 — the share could never be fixed through
 * the UI again. The write is stringified now (see the PATCH route), and this
 * is what makes an already-corrupt row self-heal: readers see `[]`, the
 * dialog loads, and the next save overwrites the column with real JSON.
 *
 * Shape only — the entries themselves were normalised by `validateAgentSlots`
 * on the way in.
 */
export const readAgentSlots = (value: unknown): AgentSlot[] => {
  // A `jsonb` read comes back parsed, so a string here means the column holds
  // a JSON *string* (a double-stringified write) — unwrap one level, then
  // apply the same shape check.
  const parsed =
    typeof value === "string"
      ? (() => {
          try {
            return JSON.parse(value) as unknown;
          } catch {
            return null;
          }
        })()
      : value;
  return Array.isArray(parsed) ? (parsed as AgentSlot[]) : [];
};

export const EXTERNAL_LOGIN_ONLY = "External release requires a login share.";
export const EXTERNAL_NEEDS_TEAM =
  "External release requires the share to be granted to at least one team.";
export const EXTERNAL_SUPER_ADMIN_ONLY = "Only a super admin can release an artifact externally.";
export const EXTERNAL_TEAM_NAME = "external";

/**
 * Validates the `external_access` flag against the RESULTING state of the
 * share: its auth mode, its rights_mode and the teams granted on it. Returns an
 * error text or null. `false` and `undefined` are always valid. A released
 * share must be a login share scoped to at least one team. The team named
 * `external` holds self-registered guests, so granting it on an externally
 * released share would hand the share to anyone who signs up.
 */
export const validateExternalAccess = (input: {
  external_access?: unknown;
  auth_mode: string;
  rights_mode?: string | null;
  teams?: { name: string }[];
}): string | null => {
  const flag = input.external_access;
  if (flag === undefined) return null;
  if (typeof flag !== "boolean") return "external_access must be a boolean.";
  if (!flag) return null;
  if (input.auth_mode !== "regular") return EXTERNAL_LOGIN_ONLY;
  const teams = input.teams ?? [];
  if (input.rights_mode !== "teams" || teams.length === 0) return EXTERNAL_NEEDS_TEAM;
  if (teams.some((t) => String(t.name).trim().toLowerCase() === EXTERNAL_TEAM_NAME)) {
    return `The team "${EXTERNAL_TEAM_NAME}" holds self-registered guests and cannot be used for external release.`;
  }
  return null;
};

/**
 * Only a super admin may turn `external_access` on (create, or PATCH from
 * not-true to true). Turning it off, keeping it, or not touching it is left to
 * whoever may manage the share. A non-boolean is not a 403 but a 400 from
 * validateExternalAccess.
 */
export const mayChangeExternalRelease = (
  user: { super_admin?: boolean | null },
  requested: unknown,
  current: unknown,
): boolean => requested !== true || current === true || user.super_admin === true;

/** Names of the teams with the given ids (one small lookup by id). */
export const teamNamesByIds = async (db: Knex, ids: unknown[]): Promise<{ name: string }[]> => {
  const clean = ids.filter((id) => id !== undefined && id !== null);
  if (!clean.length) return [];
  const rows: { name: string }[] = await db("teams").whereIn("id", clean as any[]).select("name");
  return rows;
};

/**
 * PATCH helpers. The flag that results from body and row is checked against
 * the resulting auth mode, rights_mode and teams, so a released row moved off
 * "regular", off `rights_mode: "teams"` or to no team is refused unless the
 * same body clears the flag. `externalAccessCheckApplies` says whether the
 * check runs at all (the body names the flag, or the row is released);
 * `externalAccessNeedsTeams` says whether the teams matter, so the caller
 * queries them only then.
 */
export const externalAccessCheckApplies = (
  input: UpdateShareInput,
  row: { external_access?: boolean | null },
): boolean => input.external_access !== undefined || row.external_access === true;

export const externalAccessNeedsTeams = (
  input: UpdateShareInput,
  row: { auth_mode: string; external_access?: boolean | null },
): boolean => {
  const mode = input.auth_mode ?? row.auth_mode;
  const effective = input.external_access !== undefined ? input.external_access : row.external_access === true;
  return effective === true && mode === "regular";
};

export const validateExternalAccessUpdate = (
  input: UpdateShareInput,
  row: { auth_mode: string; external_access?: boolean | null; rights_mode?: string | null },
  teams: { name: string }[],
): string | null => {
  const mode = input.auth_mode ?? row.auth_mode;
  const effective = input.external_access !== undefined ? input.external_access : row.external_access === true;
  return validateExternalAccess({
    external_access: effective,
    auth_mode: mode,
    rights_mode: resultingRightsMode(input, row),
    teams,
  });
};

/** The rights_mode a PATCH leaves on the row (as planShareUpdate writes it). */
const resultingRightsMode = (
  input: UpdateShareInput,
  row: { auth_mode: string; rights_mode?: string | null },
): string => {
  const mode = input.auth_mode ?? row.auth_mode;
  if (mode !== "regular") return "public";
  return input.rights_mode ?? (row.auth_mode === "regular" ? (row.rights_mode ?? "private") : "private");
};

export type ShareRowForUpdate = {
  name: string;
  auth_mode: string;
  password_hash: string | null;
  rights_mode: string | null;
  created_by: number | null;
};

const RIGHTS_MODES = new Set(["private", "users", "roles", "teams", "public"]);

/** The creator, or a super admin, may change or delete a share. */
export const canManageShare = (
  row: { created_by: number | null },
  user: { id: number; super_admin?: boolean | null },
): boolean => user.super_admin === true || (row.created_by != null && String(row.created_by) === String(user.id));

/**
 * Validates a PATCH body against the row it changes. Every field is optional;
 * the resulting auth_mode is the given one or the row's. Switching to (or
 * staying in) password mode needs a password unless the row already has one.
 */
export const validateUpdateInput = (
  input: UpdateShareInput,
  row: ShareRowForUpdate,
  now: Date,
): { ok: true } | { ok: false; message: string } => {
  if (input.name !== undefined && !slugifyShareName(input.name)) {
    return { ok: false, message: "name must contain url-safe characters." };
  }
  const mode = input.auth_mode ?? row.auth_mode;
  if (mode !== "public" && mode !== "password" && mode !== "regular") {
    return { ok: false, message: "auth_mode must be public, password, or regular." };
  }
  const keepsPassword = row.auth_mode === "password" && !!row.password_hash;
  if (mode === "password" && !input.password && !keepsPassword) {
    return { ok: false, message: "A password is required for password mode." };
  }
  if (input.expires_at && Number.isNaN(new Date(input.expires_at).getTime())) {
    return { ok: false, message: "expires_at is not a valid date." };
  }
  if (input.expires_at && isExpired(input.expires_at, now)) {
    return { ok: false, message: "expires_at must be in the future." };
  }
  if (input.rights_mode !== undefined && !RIGHTS_MODES.has(input.rights_mode)) {
    return { ok: false, message: "rights_mode must be private, users, roles, teams, or public." };
  }
  if (input.s3key !== undefined && (typeof input.s3key !== "string" || !input.s3key.trim())) {
    return { ok: false, message: "s3key must be a non-empty string." };
  }
  if (input.agent_slots !== undefined) {
    const slotsResult = validateAgentSlots(input.agent_slots);
    if (!slotsResult.ok) return { ok: false, message: slotsResult.message };
  }
  return { ok: true };
};

/**
 * A share may only be re-pointed at an object its caller uploaded: a key under
 * their own `user_<id>/` prefix (`user_api/` for API-key callers) once the
 * instance's general prefix is stripped. Super admins may point anywhere.
 * Without this, a share could be aimed at any object in the bucket and the
 * content route would serve it.
 */
export const ownsObjectKey = (
  key: string,
  user: { id: number; super_admin?: boolean | null; type?: string | null },
  s3prefix?: string | null,
): boolean => {
  if (user.super_admin === true) return true;
  let k = key.replace(/^\/+/, "");
  const prefix = (s3prefix ?? "").replace(/\/+$/, "");
  if (prefix && k.startsWith(prefix + "/")) k = k.slice(prefix.length + 1);
  const owner = user.type === "api" ? "api" : String(user.id);
  return k.startsWith(`user_${owner}/`);
};

/**
 * The column patch for a validated update. `newPasswordHash` is the hash of
 * input.password when one was given. Leaving password mode drops the hash;
 * leaving regular mode resets rights_mode to the "public" sentinel the create
 * route writes for public/password shares.
 *
 * `agent_slots` is NOT reset when the row leaves regular mode, unlike
 * rights_mode above: both readers of the column (the settings route, the
 * panel route) gate on `auth_mode === "regular"`, so stale slots on a
 * public/password row are unreachable, and regaining the old assignments on
 * switching back to regular is the friendlier behaviour. This is deliberate
 * — do not add clearing logic here.
 */
export const planShareUpdate = (
  input: UpdateShareInput,
  row: ShareRowForUpdate,
  newPasswordHash: string | null,
  now: Date,
): Record<string, unknown> => {
  const mode = input.auth_mode ?? row.auth_mode;
  const patch: Record<string, unknown> = { auth_mode: mode, updatedAt: now };
  if (input.name !== undefined) patch.name = slugifyShareName(input.name);
  if (input.s3key !== undefined) patch.s3key = input.s3key;
  if (input.content_type !== undefined) patch.content_type = input.content_type;
  patch.password_hash = mode === "password" ? (newPasswordHash ?? row.password_hash) : null;
  if (input.expires_at !== undefined) patch.expires_at = input.expires_at;
  patch.rights_mode = resultingRightsMode(input, row);
  if (input.agent_slots !== undefined) {
    const slotsResult = validateAgentSlots(input.agent_slots);
    if (slotsResult.ok) patch.agent_slots = slotsResult.slots;
  }
  // Type and mode compatibility are checked by validateExternalAccessUpdate.
  if (typeof input.external_access === "boolean") patch.external_access = input.external_access;
  return patch;
};

export const hashSharePassword = (password: string): Promise<string> =>
  bcrypt.hash(password, 10);

export const verifySharePassword = (
  password: string,
  hash: string,
): Promise<boolean> => bcrypt.compare(password, hash);

export const contentHeadersFor = (
  key: string,
  contentType: string | null,
  filename: string,
): { contentType: string; disposition?: string } => {
  if (isHtmlKey(key)) return { contentType: "text/html; charset=utf-8" };
  return {
    contentType: contentType || "application/octet-stream",
    disposition: `attachment; filename="${filename.replace(/"/g, "")}"`,
  };
};

export type PublicMeta = {
  auth_mode: string;
  expires_at: string | Date | null;
  filename: string;
  content_type: string | null;
  is_html: boolean;
  /** Explicit kind ("template") or null; lets the viewer present a share as the list does. */
  kind: string | null;
};

/**
 * The unauthenticated `meta` payload. Only low-sensitivity fields: never the
 * password hash, never bytes.
 *
 * `auth_mode` is what a caller needs in order to know whether an artifact can
 * receive its viewer's identity — it is the capability. A `grant_viewer_identity`
 * field used to be reported here alongside it; it is gone with the per-row grant.
 */
export const publicMetaFor = (row: {
  auth_mode: string;
  expires_at?: string | Date | null;
  s3key: string;
  content_type?: string | null;
  kind?: string | null;
}): PublicMeta => ({
  auth_mode: row.auth_mode,
  expires_at: row.expires_at ?? null,
  filename: deriveFilename(row.s3key),
  content_type: row.content_type ?? null,
  is_html: isHtmlKey(row.s3key),
  kind: typeof row.kind === "string" && row.kind ? row.kind : null,
});

// `authorizeIdentityGrant` and `parseIdentityGrantBody` lived here, serving the
// PATCH /shared-artifacts/:name/viewer-identity route. Both are gone with it:
// `auth_mode: "regular"` is now the capability on its own, so there is no grant
// to authorize, parse, store or report. The three columns are gone from
// core-schema.ts too — see the note there about dropping them from databases
// that already ran init-db.

export const getSharedArtifactByName = (db: Knex, name: string) =>
  db("shared_artifacts").where({ name }).first();
