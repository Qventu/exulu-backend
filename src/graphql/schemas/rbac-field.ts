import { RBACResolver } from "@EE/rbac-resolver.ts";

/**
 * The `RBAC` field of a row of an RBAC table. A request forwarded by the
 * companion server gets `null`: who else a row is shared with is not part of
 * what an external account may see.
 */
export const resolveRbacField = async (
  table: { name: { singular: string } },
  parent: { id: string; rights_mode: string },
  context: { db: any; user?: { via_companion?: boolean } },
) => {
  if (context.user?.via_companion === true) return null;
  return RBACResolver(context.db, table.name.singular, parent.id, parent.rights_mode);
};
