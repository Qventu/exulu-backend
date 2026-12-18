/**
 * An API key is a `users` row with `type: "api"`. Whatever is stored in its
 * `super_admin` column, a key never authenticates as a super admin: super-admin
 * rights belong to people, not to credentials that can be copied or leaked.
 */
export const asKeyIdentity = <T extends Record<string, unknown>>(
  row: T,
): T & { super_admin: false } => ({ ...row, super_admin: false });
