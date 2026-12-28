/**
 * platform_configurations rows that hold instance-wide decisions. The table is a generic
 * RBAC table, so the generated mutations refuse these keys unless the caller is a super
 * admin (src/graphql/mutations/index.ts). The code that owns each row writes it directly.
 *
 *  - skill_request_hosts: hosts a skill's request actions may call (ee/invoke-skills).
 *  - sidekick_settings: the Sidekick's own settings (ee/sidekick/settings.ts).
 */
/** The row of hosts a skill's request actions may call; owned by ee/invoke-skills/skill-actions/approvals.ts. */
export const SKILL_REQUEST_HOSTS_KEY = "skill_request_hosts";

export const PROTECTED_CONFIG_KEYS: readonly string[] = [SKILL_REQUEST_HOSTS_KEY, "sidekick_settings"];

export const isProtectedConfigKey = (key: unknown): boolean =>
  typeof key === "string" && PROTECTED_CONFIG_KEYS.includes(key);

/** Columns a client may read but never write through the generated input types, per table. */
export const SERVER_OWNED_FIELDS: Record<string, readonly string[]> = {
  skills: ["request_approvals"],
  // The cutoff for personal tokens: set by the two invalidation routes (exulu/token-invalidation.ts),
  // never by a client, or a revocation could be undone or a user locked out.
  users: ["tokens_valid_after"],
};
