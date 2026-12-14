import type { Knex } from "knex";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import type { User } from "@EXULU_TYPES/models/user";
import { applyAccessControl } from "./utilities/access-control";

interface Viewer {
  db: Knex;
  table: ExuluTableDefinition;
  user?: User;
}

function viewerId(user?: User) {
  if (!user?.id || user.type === "api" || user.via_companion || user.scope_mode === "agents") {
    throw new Error("Chat pins require a signed-in workspace user.");
  }
  return user.id;
}

// Same visibility as chat history, including read-only shares. A pin cannot
// confer access, and routine/workflow runs are never chat history.
function visibleChats({ db, table, user }: Viewer): Knex.QueryBuilder {
  const query = db("agent_sessions").whereNull("agent_sessions.run");
  return applyAccessControl(table, query, user, "agent_sessions");
}

export function pinnedChats(viewer: Viewer, agentId: string, fields: string[]) {
  const userId = viewerId(viewer.user);
  return visibleChats(viewer)
    .join("chat_pins", "chat_pins.session_id", "agent_sessions.id")
    .where("chat_pins.user_id", userId)
    .where("agent_sessions.agent", agentId)
    .select(fields.map((field) => "agent_sessions." + field))
    .orderBy("chat_pins.pinned_at", "desc")
    .orderBy("agent_sessions.id");
}

export async function setChatPinned(viewer: Viewer, id: string, pinned: boolean): Promise<boolean> {
  const key = { user_id: viewerId(viewer.user), session_id: id };
  if (!pinned) {
    // Removing only the caller's preference is safe even after access changed.
    await viewer.db("chat_pins").where(key).del();
    return true;
  }
  const visible = await visibleChats(viewer).where("agent_sessions.id", id).first("id");
  if (!visible) return false;
  await viewer.db("chat_pins").insert(key).onConflict(["user_id", "session_id"]).ignore();
  return true;
}
