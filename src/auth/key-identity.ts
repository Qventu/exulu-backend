/**
 * An API key is a `users` row with `type: "api"`. Whatever is stored in its
 * `super_admin` column, a key never authenticates as a super admin: super-admin
 * rights belong to people, not to credentials that can be copied or leaked.
 */
export const asKeyIdentity = <T extends Record<string, unknown>>(
  row: T,
): T & { super_admin: false } => ({ ...row, super_admin: false });

/**
 * A `users` row loaded from the database to act as (a worker running a job a
 * key enqueued, a channel turn, a session token): a key row goes through
 * `asKeyIdentity`, every other row is returned unchanged, so a super-admin
 * person stays one. A missing row (null/undefined) passes through.
 */
export function asStoredIdentity<T>(row: T): T {
  if (row && typeof row === "object" && (row as { type?: unknown }).type === "api") {
    return asKeyIdentity(row as T & Record<string, unknown>);
  }
  return row;
}
