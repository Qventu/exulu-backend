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
 * explicit rbac "write" grant counts, given to the user, to the user's role or
 * to the user's team, on `entity` + the row id. Used by both write gates
 * (GraphQL validateWriteAccess and checkItemWriteAccess) so they cannot drift.
 * Role and team may be an object ({ id }) or a bare id.
 */
export const hasCompanionWriteGrant = async (
  db: Knex,
  entity: string,
  id: string,
  user: User,
): Promise<boolean> => {
  const roleId = idOf(user.role);
  const teamId = idOf(user.team);
  const grant = await db
    .from("rbac")
    .where({ entity, target_resource_id: id, rights: "write" })
    .andWhere(function (this: Knex.QueryBuilder) {
      this.where({ access_type: "User", user_id: user.id });
      if (roleId !== undefined) this.orWhere({ access_type: "Role", role_id: roleId });
      if (teamId !== undefined) this.orWhere({ access_type: "Team", team_id: teamId });
    })
    .first();
  return !!grant;
};
