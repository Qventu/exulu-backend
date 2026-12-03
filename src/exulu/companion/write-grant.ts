import type { Knex } from "knex";
import type { User } from "@EXULU_TYPES/models/user";

const idOf = (v: unknown): string | number | undefined => {
  const id = typeof v === "object" && v !== null ? (v as { id?: unknown }).id : v;
  if (typeof id === "number") return id;
  if (typeof id === "string" && id !== "") return id;
  return undefined;
};

/**
 * Whether a request forwarded by the companion server may write a row: only an
 * explicit rbac "write" grant counts, and only the kind the row's `rights_mode`
 * names — a User grant for "users", a Role grant for "roles", a Team grant for
 * "teams" — exactly as the read filter (applyAccessControl) does. rbac rows
 * survive a change of `rights_mode`, so a grant of another kind is stale and
 * gives nothing; `public`, `private` and any other mode give nothing at all.
 * Used by both write gates (GraphQL validateWriteAccess and
 * checkItemWriteAccess) so they cannot drift. Role and team may be an object
 * ({ id }) or a bare id.
 */
export const hasCompanionWriteGrant = async (
  db: Knex,
  entity: string,
  id: string,
  user: User,
  rightsMode: string | null | undefined,
): Promise<boolean> => {
  let grantee: Record<string, unknown>;
  if (rightsMode === "users") {
    grantee = { access_type: "User", user_id: user.id };
  } else if (rightsMode === "roles") {
    const roleId = idOf(user.role);
    if (roleId === undefined) return false;
    grantee = { access_type: "Role", role_id: roleId };
  } else if (rightsMode === "teams") {
    const teamId = idOf(user.team);
    if (teamId === undefined) return false;
    grantee = { access_type: "Team", team_id: teamId };
  } else {
    return false;
  }
  const grant = await db
    .from("rbac")
    .where({ entity, target_resource_id: id, rights: "write", ...grantee })
    .first();
  return !!grant;
};
