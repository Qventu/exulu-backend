import { verifySharePassword } from "./shared-artifacts";
import { guestFilesEnabled } from "./guest-session-files";

export type GuestAuthMode = "public" | "password" | "regular";

export interface PublicAgentView {
  id: string;
  name: string;
  description: string;
  image: string | null;
  welcomemessage: string;
  /**
   * The welcome message in further languages, keyed by locale ("de", "pt-BR").
   * `welcomemessage` is the default — shown for English and for every language
   * without an entry here. Always an object, empty when none are written.
   */
  welcomemessage_translations: Record<string, string>;
  slug: string;
  guest_auth_mode: GuestAuthMode;
  guest_has_cover: boolean;
  /**
   * Presence flags only, deliberately not the storage keys — same shape as
   * guest_has_cover. The bytes are served by /public-agents/:id/animation/:kind
   * so a guest never sees an internal object path.
   */
  guest_has_idle_animation: boolean;
  guest_has_responding_animation: boolean;
  /**
   * Signed-in guests may upload files to, and download files from, their
   * conversation: the agent has a file sandbox and its guests sign in. A flag
   * only; the session-files routes enforce the same rule on their own.
   */
  guest_files_enabled: boolean;
}

const LOCALE_KEY = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

/**
 * The language versions of a welcome message, reduced to what is safe to hand
 * to an anonymous visitor: locale-shaped keys with non-empty text. The column
 * is free-form JSON, so anything else an API call wrote into it is dropped
 * here rather than trusted. Accepts the object or its JSON string — json
 * columns come back as either.
 */
export const welcomeTranslations = (raw: unknown): Record<string, string> => {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, text] of Object.entries(value)) {
    if (!LOCALE_KEY.test(key) || typeof text !== "string") continue;
    const trimmed = text.trim();
    if (trimmed) result[key] = trimmed;
  }
  return result;
};

/**
 * The ONLY projection public endpoints may return. Never widen without
 * updating the spec's security section (no instructions/tools/model leak).
 */
export const publicAgentView = (
  row: {
    id: string;
    name?: string | null;
    description?: string | null;
    image?: string | null;
    welcomemessage?: string | null;
    welcomemessage_translations?: unknown;
    guest_auth_mode?: string | null;
    guest_cover_image?: string | null;
    animation_idle?: string | null;
    animation_responding?: string | null;
    sandbox_enabled?: boolean | null;
  },
  slug: string,
): PublicAgentView => ({
  id: row.id,
  name: row.name ?? "",
  description: row.description ?? "",
  image: row.image ?? null,
  welcomemessage: row.welcomemessage ?? "",
  welcomemessage_translations: welcomeTranslations(row.welcomemessage_translations),
  slug,
  guest_auth_mode: (row.guest_auth_mode as GuestAuthMode) || "regular",
  guest_has_cover: !!row.guest_cover_image,
  guest_has_idle_animation: !!row.animation_idle,
  guest_has_responding_animation: !!row.animation_responding,
  guest_files_enabled: guestFilesEnabled(row),
});

export type GuestGate =
  | { allowed: true; via: "rbac-public" | "guest" }
  | { allowed: false; status: number; message: string };

/**
 * Single decision for the agent run route (spec §3.4). Run-only: a `true`
 * here must never be used to authorize GraphQL reads/writes.
 * - anonymous: rights_mode=public (legacy) OR guest public OR guest password
 *   with a verifying `x-guest-password`.
 * - authenticated: any user may run a guest-enabled agent regardless of the
 *   agent's internal RBAC. When it returns allowed:false for an authenticated
 *   user the caller falls back to the normal checkRecordAccess path.
 */
export const evaluateGuestChatAccess = async (
  agent: {
    rights_mode?: string | null;
    guest_access?: boolean | null;
    guest_auth_mode?: string | null;
    guest_password_hash?: string | null;
  },
  userId: string | number | undefined,
  guestPassword: string | undefined,
): Promise<GuestGate> => {
  // When the admin explicitly published the agent (guest_access), the guest
  // mode GOVERNS anonymous access — even for internally-public agents.
  // Otherwise a guest password/login gate would be silently bypassed by the
  // legacy rights_mode=public anonymous path below.
  if (agent.guest_access) {
    if (userId != null) return { allowed: true, via: "guest" };
    const mode = (agent.guest_auth_mode as GuestAuthMode) || "regular";
    if (mode === "public") return { allowed: true, via: "guest" };
    if (mode === "password") {
      if (agent.guest_password_hash && guestPassword) {
        const ok = await verifySharePassword(guestPassword, agent.guest_password_hash);
        if (ok) return { allowed: true, via: "guest" };
        return { allowed: false, status: 401, message: "Incorrect password." };
      }
      return { allowed: false, status: 401, message: "Password required." };
    }
    return { allowed: false, status: 401, message: "Authentication required." };
  }
  // Legacy: internally-public agents stay anonymously reachable when the
  // agent is NOT guest-published (pre-existing rights_mode=public behavior).
  if (userId == null && agent.rights_mode === "public") {
    return { allowed: true, via: "rbac-public" };
  }
  return { allowed: false, status: 401, message: "Authentication required." };
};
