/**
 * platform_configurations rows that hold instance-wide decisions. The table is a generic
 * RBAC table, so the generated mutations refuse these keys unless the caller is a super
 * admin (src/graphql/mutations/index.ts). The code that owns each row writes it directly.
 *
 *  - skill_request_hosts: hosts a skill's request actions may call (ee/invoke-skills).
 *  - sidekick_settings: the Sidekick's own settings (ee/sidekick/settings.ts).
 */
export const PROTECTED_CONFIG_KEYS: readonly string[] = ["skill_request_hosts", "sidekick_settings"];

export const isProtectedConfigKey = (key: unknown): boolean =>
  typeof key === "string" && PROTECTED_CONFIG_KEYS.includes(key);

/** Columns a client may read but never write through the generated input types, per table. */
export const SERVER_OWNED_FIELDS: Record<string, readonly string[]> = {
  skills: ["request_approvals"],
};
