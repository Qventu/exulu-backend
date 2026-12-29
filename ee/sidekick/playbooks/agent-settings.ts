/**
 * Playbook "agent-settings": what each AgentChanges key does, in the agent
 * editor's vocabulary (frontend messages/en.json, agents.editor), and what is
 * out of reach in this release. Every statement follows agent-changes.ts and
 * agent-tools.ts; the knowledge settings list is interpolated from
 * KNOWLEDGE_SEARCH_SCALAR_KEYS so it cannot drift.
 */
import { KB_EDITOR_TOOL_ID } from "@SRC/templates/tools/kb-editor-config";

import { KNOWLEDGE_SEARCH_SCALAR_KEYS, SEARCH_TOOL_ID } from "../agent-changes";

/** Editor label and meaning of each scalar knowledge search setting. */
const KNOWLEDGE_SETTING_NOTES: Record<keyof typeof KNOWLEDGE_SEARCH_SCALAR_KEYS, string> = {
  instructions: '"Extra instructions": when and how the search should look, in plain words.',
  reranker: '"Reranker": a reranker id from the rerankers list, or "none". Reranking sorts results by relevance before the agent sees them.',
  utility_model: '"Utility model": a model name for the search\'s small internal steps; empty means the agent\'s own model.',
  max_steps: '"Max knowledge searches per message": 0 means no separate limit (the agent\'s max tool steps still apply).',
  managed_context: '"Managed context": the user decides which items from which knowledge bases are searched.',
  require_preselected_contexts: '"Require chosen knowledge bases": the user is asked to pick knowledge bases before a search runs.',
  logging: '"Debug logging": detailed search logs on the server, for troubleshooting only.',
  project_search: '"Search attached project items": in a project chat, also search the project\'s items. On by default.',
  show_sources_to_external_users: '"Show sources to external users": guests see which documents an answer came from.',
  suppress_duplicate_passages: "Keeps only the best copy when several results have near-identical text (the same page uploaded twice). On by default.",
};

const knowledgeSettingLines = (Object.keys(KNOWLEDGE_SEARCH_SCALAR_KEYS) as Array<keyof typeof KNOWLEDGE_SEARCH_SCALAR_KEYS>)
  .map((key) => `  - \`${key}\` (${KNOWLEDGE_SEARCH_SCALAR_KEYS[key]}): ${KNOWLEDGE_SETTING_NOTES[key]}`)
  .join("\n");

export const AGENT_SETTINGS = `# Agent settings: what you can change, and what you cannot

You change agents with two tools. Both ask the user for approval, both act with the rights of the person who approves, and both go through the same checks as the agent editor's Save.

- \`sidekick_agent_create\` takes \`{ changes }\`; \`changes.name\` is required. The new agent is private to its creator, who gets write access. Everything else in \`changes\` is checked first and applied right after the agent is created. If that second step fails, the agent exists and the result says so with its id: finish with \`sidekick_agent_update\`, do not create it again.
- \`sidekick_agent_update\` takes \`{ agentId, changes }\`. Send only what should change; the change is applied to the agent as it is at the moment of approval. Read the agent first (playbook \`reading-the-instance\`), so you describe the change against what is really there.
- Unknown keys are refused and nothing is changed. When nothing differs from the current values, the result says so and nothing is saved.
- If the agent has unsaved edits open on screen, the update is refused. Ask the user to save or discard their edits, then try again.
- The user can allow further changes to the same agent for this chat. Changes to access or guest access, any grant of the knowledge base editor, letting the agent write without asking, a different agent, and every new agent always ask again.

When you talk to the user, use the section and field names below (the ones on the agent editor), not the key names.

## Basics
- \`name\` ("Name"), \`description\` ("Description"), \`category\` ("Category").
- \`model\` ("Model"): a \`model_name\` from the model list. See the Model point of the method for how to choose.

## Instructions
- \`instructions\` ("Custom instructions"): the agent's system prompt, up to 40,000 characters. You send the whole text, which replaces the old one; to change one paragraph, read the current text and send it back with only that paragraph changed. Prompt templates attached to the agent are managed in the editor.

## Chat experience
- \`welcomemessage\` ("Welcome message"): shown when the agent is first opened in chat. It is the default for every language that has no version of its own (the editor asks for English here); versions in other languages are added in the editor.
- \`sandbox_enabled\` ("File sandbox"): gives the agent a file workspace. Skill scripts and file generation need it.
- \`feedback\` ("Feedback collection"): shows a thumbs up and a thumbs down under each of the agent's answers; a thumbs down can carry a comment. The ratings appear on the Feedback screen (/feedback), and you can read them to improve the agent (playbook \`method\`, section "Improving an agent from feedback"). When someone asks to switch on "feedback" for an agent, this is what they mean.
- \`max_tool_steps\` ("Max tool steps per message"): how many tool or reasoning steps the agent may take on one message, 0 to 50. 0 means the platform default (10).

## Tools & skills
- \`tools.enable\` / \`tools.disable\` ("Tools" and "Sub-agents"): tool ids from the tool list, and agent ids for sub-agents (entries of type "agent"). A sub-agent must be an agent the user can see. A tool that has its own settings is added with empty settings, except the knowledge base editor, which you set with \`knowledge_editor\` (below); for the others, tell the user to fill in the settings on the agent's Tools & skills section. The Sidekick's own tools cannot be added to an agent.
- \`skills.attach\` / \`skills.detach\` ("Skills"): skill ids. Skill scripts run in the file sandbox, so switch \`sandbox_enabled\` on for them; the request actions of a skill (calls to another system, playbook \`method\`, section Integrations) are sent by the platform and need no sandbox; an agent without one sees only the skill's, each action's and each input's description, so those must work on their own.
- \`connectors.attach\` / \`connectors.detach\` ("Connectors"): connector names or ids; with attach you may list \`tools\` to switch on only some of the reviewed tools. Only a connector that is ready can be attached (playbook \`method\`, section Connectors).
- \`tools.web_search\` ("Web search" in the tool's settings): \`{ provider, variable }\` gives the agent web search. \`provider\` is \`perplexity\` (the default), \`tavily\` or \`brave\`; \`variable\` is the name of the stored variable that holds the key for that search service. Switching on \`internet_search\` without it is refused, so send it in the same change as \`tools.enable\`.
  - Ask the person whether the agent should use a key that is already stored (read the variables first and offer their names) or a new one. For a new one, ask for it with \`sidekick_request_secret\` (provider choices \`perplexity\`, \`tavily\`, \`brave\`; suggested name for example \`agent_web_search_key\`); it returns the variable name and provider to use.
  - Say plainly that when two agents use the same variable, they share the same account at the search service: the costs are shared costs, and one agent's searches count against the other's limits.
  - It never switches on automatic search. Searching on every message stays off unless the person asks for it, and then it is set in the editor.

## Knowledge & memory: knowledge search
Knowledge search is the agent's search over knowledge bases (the "Configure knowledge search" steps in the editor). Setting any of these keys switches it on for an agent that does not have it.
- \`knowledge.contexts\` ("Sources"): the ids of the knowledge bases to search, at least one. Every other knowledge base the user can see is switched off for this agent; ones the user cannot see are left as they are. To remove knowledge search entirely, use \`tools.disable: ["${SEARCH_TOOL_ID}"]\` instead.
- \`knowledge.glossary\` ("Vocabulary", "Glossary"): a list of \`{ term, meaning }\`. It replaces the whole glossary, so to add a term, read the current one first and send the full list. The current glossary is in the agent's \`tools\`: the \`${SEARCH_TOOL_ID}\` entry, config row \`vocabulary\`, field \`glossary\`. "Names & codes", query rewrites and the document description in the same step stay as they are.
- \`knowledge.settings\`: only these simple settings, by key:
${knowledgeSettingLines}
  Routing rules, the Memory step of the search, Advanced tuning and Verification (claim checks) are set in the editor only in this release.

## Knowledge & memory: knowledge base editor
The knowledge base editor ("Knowledge base editor") lets the agent save to knowledge bases: add new items ("Create") or change existing ones ("Update"). Switched on without grants it can write nowhere, so always set the grants with it.
- \`knowledge_editor.contexts\`: knowledge base id → \`{ create, update }\`. It sets the grants for every knowledge base the user can see: one the agent could write to before and that you leave out (or send with both false) loses its grant; knowledge bases the user cannot see keep theirs. So to add one, read the agent first and send the current grants together with the new one. The current grants are in the agent's \`tools\`: the \`${KB_EDITOR_TOOL_ID}\` entry, config row \`knowledge_bases\` (a JSON text of the same shape). An id the user cannot see is refused. \`contexts\` is required whenever you send \`knowledge_editor\`.
- \`knowledge_editor.skip_approval\` ("Skip chat approval"): \`true\` lets the agent write without asking in the chat; \`false\` makes it ask for each write; left out keeps the current setting.
- Every grant and every \`skip_approval: true\` asks the user for approval again, even when they allowed changes to this agent for the chat: either one lets the agent change knowledge that other people rely on. Before you send one, say which knowledge bases the agent may write to and whether it will ask first. Also say that during a test run, and in a routine with automatic approval, the agent writes without asking anyway (playbook \`testing-and-scheduling\`).

## Knowledge & memory: memory
- \`memory.context\` ("Long-term memory", "Stored in"): the id of a memory base from the memory base list; pick one marked valid. \`null\` turns memory off and clears its settings; memories already saved stay in the memory base.
- \`memory.config\`: the memory settings. It is merged one level deep over the current settings, so always send a whole group:
  - \`retrieval: { enabled, limit }\`: "Look up memories before every answer" (true or false) and "Memories per answer" (1 to 50, default 10).
  - \`visibility\`: "Visibility question"; \`"ask"\` (ask every time, the default) or \`"preselect_private"\`.
  - \`guests: { showRecalled }\`: "Show recalled memories to guests".

## Access
- \`access.rights_mode\` ("Access"): \`"private"\` (only the owner), \`"users"\` (shared with named users), \`"roles"\` (shared with roles) or \`"public"\` (everyone in the workspace).
- \`access.users\` / \`access.roles\`: lists of \`{ id, rights }\` with rights \`"read"\` (may use the agent) or \`"write"\` (may also change it). A list you send replaces that list; one you leave out is kept. When you change the user list, keep the current user's own write grant, or they lose the right to change the agent.
- Sharing with a team is not available for agents in this release. Team grants the agent already has are kept when you change users or roles.

## Guest access
- \`guest_access: { enabled, mode }\` ("Guest access", "Access mode"): makes the agent usable by people without an account. \`mode: "public"\` is "Public" (anyone with the link, no sign-in); \`mode: "email"\` is "Login" (guests sign in with their email; new guests register with a code sent by email, so email sending must be set up on the instance, while people who already have an account can sign in without it). Password mode is not available through you; if the agent is set to password mode, pass a mode when you switch guest access on.
- Before switching it on, tell the user that the agent's name, description and avatar become publicly listed, that guests can read whatever the agent's knowledge contains, and that a budget is strongly recommended (set on the Guest access section by someone with budget rights).

## Known limitation: parts the user cannot see
Changing \`tools\` or \`knowledge\` rewrites the agent's whole tool list from what the current user can read. When the agent uses a part the user cannot see (for example a sub-agent that is not shared with them), the update is refused and nothing is changed, so nothing is dropped. Tell the user that this agent uses parts they cannot see, so its tools and knowledge cannot be changed here, and that an owner of the agent can make the change. Other changes (instructions, access, memory and so on) still work.

## Web search for the Sidekick itself
Your own web search and your recommended model are read with \`sidekick_settings_read\` and changed with \`sidekick_settings_set\`. Only a super admin can change them, and every change asks for approval. To set up your own web search: ask the person which search service they use (\`perplexity\`, \`tavily\` or \`brave\`), ask for the key with \`sidekick_request_secret\` (suggested name \`sidekick_web_search_key\`, with those provider choices), then call \`sidekick_settings_set\` with the provider and the variable name the card returned. Describe it as "a key for the search service", never as an API credential. If the person is not a super admin, say so and tell them to ask one.

## Tests and routines
Tests of an agent and routines (an agent working through steps on its own, on a schedule or when an e-mail arrives) have their own tools; load the playbook \`testing-and-scheduling\` before you use them.

## Keys and variables
You ask for a key with \`sidekick_request_secret\`, which shows a secure card where the person types it; you only learn the name it was stored under. Never ask for a key in the chat. A person whose role may not manage keys gets no card.

## Out of reach in this release
Say so plainly and name the place where it is done by hand:
- New knowledge bases and uploading documents: **Knowledge** screen (/data). New memory bases: **Memory** screen (/memory).
- Looking at, changing or deleting stored variables: the **Variables** screen (/variables).
- Publishing and linking artifacts are manual. With file tools you can create and review the HTML file. An artifact is linked to an agent on the artifact itself, on the **Artifacts** screen (/artifacts); an agent has no artifact section. Never tell the user otherwise.
- The avatar and its animations: the agent's Appearance section.
- A guest password: the agent's Guest access section.
- Settings of a tool (other than the knowledge base editor), welcome message language versions, prompt templates, routing, advanced tuning and claim checks of knowledge search, budgets: the agent editor.
- Deleting or duplicating an agent: the Agents screen (/agents).
- Users and roles, including super-admin status: never changed through you; that is for an administrator on the **Users** screen (/users).
`;
