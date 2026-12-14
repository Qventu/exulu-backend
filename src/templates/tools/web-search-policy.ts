import type { ExuluAgentToolConfig } from "@EXULU_TYPES/models/exulu-agent-tool-config";

/** Only an explicit saved switch on the built-in search tool is a grant. */
export function automaticWebSearch(id: string, tool?: ExuluAgentToolConfig): boolean {
  if (id !== "internet_search" || tool?.id !== id) return false;
  const setting = tool.config?.find((field) => field.name === "automatic_web_search");
  return setting?.type === "boolean" && (setting.variable === true || setting.variable === "true");
}

// Log the saved state on each tool configuration write, including removal.
// Never emit a query, tool parameters, keys or the rest of the configuration.
export function auditSearchPolicy(actor: string | number, agent?: { id: string; tools?: unknown }) {
  if (!agent?.id) return;
  const tool = Array.isArray(agent.tools)
    ? agent.tools.find((row) => row?.id === "internet_search")
    : undefined;
  console.info("[EXULU] web search policy saved", {
    at: new Date().toISOString(),
    actor,
    agent: agent.id,
    automatic: Array.isArray(tool?.config) && automaticWebSearch("internet_search", tool),
  });
}
