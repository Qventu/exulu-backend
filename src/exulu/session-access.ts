import { RBACResolver } from "@EE/rbac-resolver.ts";
import { checkRecordAccess } from "@SRC/utils/check-record-access.ts";
import type { User } from "@EXULU_TYPES/models/user";

/**
 * The `rbac.entity` value session grants are stored under. The GraphQL
 * mutations write `table.name.singular` and applyAccessControl reads the same,
 * so anything else here matches no rows and silently denies every shared user.
 */
export const SESSION_RBAC_ENTITY = "agent_session";

/**
 * Whether `user` may read/write the session, by ownership or by an RBAC grant.
 * A write grant also satisfies a read check, as it does for skills and
 * projects: whoever may upload files to a session must be able to list them.
 * checkRecordAccess alone matches the grant to the request exactly, and that
 * shared rule is left as it is.
 */
export async function hasSessionAccess(
  db: any,
  session: { id: string; rights_mode?: string | null; [key: string]: any },
  rights: "read" | "write",
  user: User,
): Promise<boolean> {
  const rbac = await RBACResolver(
    db,
    SESSION_RBAC_ENTITY,
    session.id,
    session.rights_mode || "private",
  );
  const record = { ...session, RBAC: rbac };
  if (await checkRecordAccess(record, rights, user)) return true;
  return rights === "read" ? checkRecordAccess(record, "write", user) : false;
}
