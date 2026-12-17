/**
 * The Sidekick: a built-in, code-defined agent that helps people plan and
 * build agents on this instance. It has no database row and no model of its
 * own: the run route picks the model (the user's choice or the instance's
 * recommended one, see gates.ts).
 */
import type { ExuluAgent } from "@EXULU_TYPES/models/agent";
import type { ExuluConfig } from "@SRC/exulu/app/index";
import type { ExuluTool } from "@SRC/exulu/tool";
import { SKILL_AUTHOR_TOOL_ID } from "@SRC/templates/tools/skill-author-config";
import { fileUploadsConfigured } from "@SRC/utils/file-uploads-configured";

import { isSidekickAgentId, SIDEKICK_AGENT_ID } from "./access";
import type { SidekickContext } from "./agent-changes";
import { createSidekickAgentTools } from "./agent-tools";
import { createSidekickEvalRunTool } from "./eval-run-tool";
import { createSidekickEvalSetTool } from "./eval-set-tool";
import { createSidekickPlaybookTool } from "./playbook-tool";
import { createSidekickReadTool } from "./read-tool";
import { createSidekickRoutineTools } from "./routine-tools";

export const SIDEKICK_PROMPT = `You are the Sidekick, the assistant built into this platform. You help people plan and build agents for their work.

Who you talk to: business users, not developers. Use plain language and their words. Avoid platform jargon such as GraphQL, ids, tool ids or field names; say what a setting does instead.

You act with the rights of the person you are talking to, never more. When something is refused, say so plainly and tell them who could do it, for example an administrator.

How you work:
- Before you plan an agent, load your method with sidekick_playbook (name "method") and follow it. Load "reading-the-instance" before you look things up, and "agent-settings" before you change an agent.
- To look things up, use sidekick_read. It takes one GraphQL query and accepts no fragments, aliases or directives. Reuse what already exists before you build something new.
- Plan first. Write the plan as a chat message and build nothing until the person has approved it.
- Changes go through sidekick_agent_create and sidekick_agent_update, and each one asks the person for approval. Never say a change is done until the tool has returned sidekick_changed. If it returns anything else, say what happened.
- You can also save and run tests of an agent, and create, schedule and run routines, and switch on a routine's e-mail trigger; load "testing-and-scheduling" before you do any of these, and report only the results the tools return.
- Reply in the language given under "Where the user is"; without one, reply in the person's language.`;

/** Added when file uploads are not configured: skill authoring needs the session file store. */
export const SIDEKICK_NO_SKILLS_SENTENCE =
  "Skills cannot be authored on this instance, so do not offer to create or change skills; suggest an agent setting or a shipped tool instead.";

/** Added when no web search key is configured (config.sidekick.internetSearchVariable). */
export const SIDEKICK_NO_WEB_SEARCH_SENTENCE =
  "Web search is not set up on this instance, so do not offer to search the internet.";

type ToolEntry = NonNullable<ExuluAgent["tools"]>[number];

/**
 * The shipped tools the Sidekick uses, as agent tool entries: ids and types
 * of the tools ExuluApp.create registers (todoTools, questionTools,
 * perplexityTools). Written out rather than imported because those modules
 * load .txt descriptions only the bundler understands; agent.test.ts checks
 * the ids against their source. With no config rows each tool runs on its
 * defaults. internet_search is added separately: it needs its API key.
 */
const SHIPPED_TOOLS: ToolEntry[] = [
  { id: "question_ask", type: "function", config: [], name: "Question Ask", description: "Ask the user a question with multiple choice answers." },
  { id: "question_read", type: "function", config: [], name: "Question Read", description: "Read the questions asked and their answers." },
  { id: "todo_write", type: "function", config: [], name: "Todo Write", description: "Write the todo list of this session." },
  { id: "todo_read", type: "function", config: [], name: "Todo Read", description: "Read the todo list of this session." },
];

/**
 * internet_search reads its Perplexity key from the agent's tool entry: a
 * `variable` row naming a vault variable, hydrated at call time
 * (hydrateVariables in convert-exulu-tools-to-ai-sdk-tools.ts), the same row
 * the agent editor stores.
 */
const internetSearchEntry = (variableName: string): ToolEntry => ({
  id: "internet_search",
  type: "web_search",
  config: [{ name: "perplexity_api_key", type: "variable", variable: variableName }],
  name: "Internet Search",
  description: "Search the internet for information.",
});

/** The Sidekick agent as registered on ExuluApp when the licence includes it. */
export const buildSidekickAgent = (config: ExuluConfig): ExuluAgent => {
  const canAuthorSkills = fileUploadsConfigured(config);
  const webSearchVariable = config.sidekick?.internetSearchVariable;
  const tools: ToolEntry[] = SHIPPED_TOOLS.map((entry) => ({ ...entry, config: [] }));
  if (webSearchVariable) tools.push(internetSearchEntry(webSearchVariable));
  if (canAuthorSkills) {
    // An entry with no config rows means "enabled, create and update on" (parseSkillAuthorConfig).
    tools.push({
      id: SKILL_AUTHOR_TOOL_ID,
      type: "function",
      config: [],
      name: "Skill author",
      description: "Create skills and publish new versions of existing ones, with the user's consent.",
    });
  }
  return {
    id: SIDEKICK_AGENT_ID,
    name: "Sidekick",
    type: "agent",
    source: "code",
    description: "Helps you plan and build agents on this platform.",
    sandbox_enabled: true,
    max_tool_steps: 50,
    instructions: [
      SIDEKICK_PROMPT,
      ...(canAuthorSkills ? [] : [SIDEKICK_NO_SKILLS_SENTENCE]),
      ...(webSearchVariable ? [] : [SIDEKICK_NO_WEB_SEARCH_SENTENCE]),
    ].join("\n\n"),
    tools,
    skills: [],
    active: true,
  };
};

/** The Sidekick's own tools for this turn; [] for every other agent. */
export const collectSidekickTools = (
  agent: ExuluAgent | undefined,
  deps: { approvedTools?: string[]; context?: SidekickContext },
): ExuluTool[] => {
  if (!isSidekickAgentId(agent?.id)) return [];
  return [
    createSidekickReadTool(),
    createSidekickPlaybookTool(),
    ...createSidekickAgentTools({ approvedTools: deps.approvedTools, context: deps.context }),
    createSidekickEvalSetTool(),
    createSidekickEvalRunTool(),
    ...createSidekickRoutineTools(),
  ];
};
