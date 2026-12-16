import type { Knex } from "knex";
import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import {
  applyAccessControl,
  hasAgentsReadAccess,
  hasAgentsWriteAccess,
} from "../utilities/access-control";

const agents = {
  name: { singular: "agent", plural: "agents" },
  RBAC: true,
  fields: [],
} as ExuluTableDefinition;

interface AgentRow {
  id: string;
  name: string;
  active: boolean;
  created_by: number | null;
  rights_mode: string;
}
interface Grant {
  target_resource_id: string;
  access_type: string;
  user_id: number | null;
  role_id: string | null;
  team_id: string | null;
}

// Mirror validateWriteAccess for the visible rows. This is display information
// only. The mutation independently rechecks the caller on every write.
export function mayConfigureAgent(user: User, agent: AgentRow, grants: Grant[]) {
  if (!hasAgentsWriteAccess(user)) return false;
  if (
    user.super_admin ||
    agent.rights_mode === "public" ||
    String(user.id) === String(agent.created_by)
  )
    return true;
  return grants.some((grant) => {
    if (grant.target_resource_id !== agent.id) return false;
    switch (agent.rights_mode) {
      case "users":
        return grant.access_type === "User" && grant.user_id === user.id;
      case "roles":
        return grant.access_type === "Role" && !!user.role?.id && grant.role_id === user.role.id;
      case "teams":
        return grant.access_type === "Team" && !!user.team?.id && grant.team_id === user.team.id;
      default:
        return false;
    }
  });
}

export async function agentAccessPreview(
  db: Knex,
  caller: User | undefined,
  args: { userId?: string; search?: string },
) {
  if (!caller?.id || caller.type === "api" || (caller as { via_companion?: boolean }).via_companion)
    throw Error("Workspace account required");
  let viewer = caller;
  if (args.userId !== undefined && args.userId !== null) {
    if (!caller.super_admin) throw Error("Super administrator required");
    const row = await db("users")
      .where({ id: args.userId })
      .select("id", "role", "team", "super_admin", "type")
      .first();
    if (!row || row.type === "api") return [];
    const role = row.role
      ? await db("roles").where({ id: row.role }).select("id", "name", "agents").first()
      : null;
    if (role?.name === "external") return [];
    viewer = { ...row, role, team: row.team ? { id: row.team } : null };
  }
  if (!hasAgentsReadAccess(viewer)) return [];
  const query = db("agents").select("id", "name", "active", "rights_mode", "created_by");
  if (args.search != null) {
    const term = args.search.trim();
    if (term.length < 2) return [];
    query
      .whereRaw("strpos(lower(name), lower(?)) > 0", [term])
      .orderBy("active", "desc", "last")
      .orderBy("updatedAt", "desc")
      .limit(5);
  } else query.orderBy("name");
  const rows: AgentRow[] = await applyAccessControl(agents, query, viewer);
  const grants: Grant[] =
    !viewer.super_admin && hasAgentsWriteAccess(viewer) && rows.length
      ? await db("rbac")
          .where({ entity: "agent", rights: "write" })
          .whereIn(
            "target_resource_id",
            rows.map((row) => row.id),
          )
          .select("target_resource_id", "access_type", "user_id", "role_id", "team_id")
      : [];
  return rows.map((agent) => ({
    id: agent.id,
    name: agent.name,
    active: agent.active === true,
    canConfigure: mayConfigureAgent(viewer, agent, grants),
  }));
}
