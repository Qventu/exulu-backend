import { isManagedMemoryPool } from "@SRC/exulu/managed-contexts";
import type { Knex } from "knex";
import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import type { ExuluAgent } from "@EXULU_TYPES/models/agent";
import type { ExuluContext } from "@SRC/exulu/context";
import { parsePipelineConfig } from "@EE/agentic-retrieval/pipeline/config";
import {
  applyAccessControl,
  hasAgentsReadAccess,
  hasKnowledgeReadAccess,
} from "../utilities/access-control";

type Request = { db: Knex; user: User };

export const knowledgeAgentType = `
  type KnowledgeAgent { id: ID!, name: String!, model: String, contexts: [ID!]!, active: Boolean! }
`;

function retrievalContextIds(agent: ExuluAgent, contexts: ExuluContext[]) {
  // The tool may have been stored as a JSON string by earlier agent editors.
  const tools = typeof agent.tools === "string" ? JSON.parse(agent.tools) : agent.tools;
  if (!Array.isArray(tools)) return;
  const tool = tools.find((t) => t?.id === "agentic_context_search");
  if (!tool) return;
  const config: Record<string, unknown> = {};
  for (const entry of tool.config ?? []) {
    if (entry.type !== "variable") config[entry.name] = entry.variable;
    else if (entry.name === "knowledge_bases") return;
  }
  const cfg = parsePipelineConfig(config);
  const bases = contexts.filter((c) => c.id !== agent.memory && !isManagedMemoryPool(c));
  const enabled = bases.filter((c) => cfg.knowledgeBases[c.id]?.enabled !== false);
  // Preserve the pipeline's restore-all behaviour when no bases are enabled.
  return (enabled.length ? enabled : bases).map((c) => c.id);
}

export function knowledgeAgentsResolver(contexts: ExuluContext[], tables: ExuluTableDefinition[]) {
  const agentTable = tables.find((t) => t.name.plural === "agents");
  return async (_: unknown, _args: unknown, { user, db }: Request) => {
    if (!agentTable || !hasKnowledgeReadAccess(user) || !hasAgentsReadAccess(user)) return [];
    const query = db("agents")
      .select("id", "name", "model", "tools", "memory", "active")
      .orderBy("name");
    const agents: ExuluAgent[] = await applyAccessControl(agentTable, query, user, "agents");
    return agents.flatMap((agent) => {
      try {
        const ids = retrievalContextIds(agent, contexts);
        if (!ids) return [];
        return [
          {
            id: agent.id,
            name: agent.name,
            model: agent.model,
            active: !!agent.active,
            contexts: ids,
          },
        ];
      } catch {
        // An invalid saved tool configuration must not hide the other agents.
        return [];
      }
    });
  };
}
