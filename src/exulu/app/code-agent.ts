import type { ExuluAgent } from "@EXULU_TYPES/models/agent";
import { isSidekickAgentId } from "@EE/sidekick/access";

/**
 * Finds a code-defined agent. The Sidekick is rebuilt on every lookup (its web
 * search and model are stored settings) and is found whatever the case of its
 * id; every other agent is the shared object, found by exact id. Code agents
 * without RBAC default to public.
 */
export const resolveCodeAgent = async (
  agents: ExuluAgent[],
  id: string,
  buildSidekick: () => Promise<ExuluAgent>,
): Promise<ExuluAgent | undefined> => {
  const sidekickRequested = isSidekickAgentId(id);
  const registered = agents.find((x) => x.id === id || (sidekickRequested && isSidekickAgentId(x.id)));
  if (!registered) return undefined;
  const agent = isSidekickAgentId(registered.id) ? await buildSidekick() : registered;
  if (!agent.RBAC) {
    agent.RBAC = { type: "public", users: [], roles: [] };
    agent.rights_mode = "public";
  }
  agent.source = "code";
  return agent;
};
