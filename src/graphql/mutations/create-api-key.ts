/**
 * Server-side generation of an API key, for `apiKeysCreateOne`.
 *
 * `usersCreateOne` takes a key the caller generated and bcrypt-hashed, so the
 * strength of the key and the cost of the hash are whatever the caller chose.
 * Here the backend picks both and hands the plaintext back exactly once.
 *
 * The shape is the one the Keys page has always produced and auth.ts parses:
 * `sk_<13 base36>_<13 base36>/<name slug>`, stored as `<bcrypt hash>/<slug>`,
 * with the synthetic `<hash>@exulu-api-user.com` address.
 */
import bcrypt from "bcryptjs";
import { randomInt } from "node:crypto";

const BASE36 = "abcdefghijklmnopqrstuvwxyz0123456789";
const MAX_NAME_LENGTH = 100;

export interface ApiKeyCredentials {
  /** Display name as given, trimmed. */
  name: string;
  /** The plaintext key the caller uses from now on. Never stored. */
  key: string;
  /** What goes into `users.apikey`. */
  stored: string;
  /** What goes into `users.email`. */
  email: string;
}

/** CSPRNG base36 string; randomInt is unbiased. */
function randomBase36(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += BASE36[randomInt(36)];
  return out;
}

/** Same rule as the Keys page: lowercase, spaces to underscores, then [a-z0-9_-]. */
export function apiKeySlug(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replaceAll(" ", "_")
    .replace(/[^a-z0-9_-]/g, "");
  return slug || "key";
}

export async function newApiKeyCredentials(name: unknown, saltRounds: number): Promise<ApiKeyCredentials> {
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error("An API key needs a name.");
  }
  const trimmed = name.trim();
  if (trimmed.length > MAX_NAME_LENGTH) {
    throw new Error(`An API key's name can be at most ${MAX_NAME_LENGTH} characters.`);
  }
  const plain = `sk_${randomBase36(13)}_${randomBase36(13)}`;
  const slug = apiKeySlug(trimmed);
  const hash = await bcrypt.hash(plain, saltRounds);
  return {
    name: trimmed,
    key: `${plain}/${slug}`,
    stored: `${hash}/${slug}`,
    email: `${hash}@exulu-api-user.com`,
  };
}

/**
 * Super admins skip the issuer rules in usersCreateOne, so nothing there
 * stops a key that can do nothing (no scope, no role, no agents). Everyone
 * else gets these checks, and stricter ones, from prepareApiKeyCreate. No
 * key is a super admin, so a Platform ("admin" scope) key always needs a role.
 */
export function assertPlatformKeyGrants(grants: Record<string, unknown>): void {
  const { scope_mode, role, agent_ids, super_admin } = grants;
  if (super_admin === true) {
    throw new Error("An API key cannot be a super admin.");
  }
  if (scope_mode !== "admin" && scope_mode !== "agents") {
    throw new Error('scope_mode is required ("admin" or "agents").');
  }
  if (scope_mode === "agents") {
    if (!Array.isArray(agent_ids) || agent_ids.length === 0) {
      throw new Error("An agents-scoped API key needs at least one agent.");
    }
    return;
  }
  if (role == null || role === "") {
    throw new Error("An API key with role scope needs a role.");
  }
}
