/**
 * Playbook "reading-the-instance": the sidekick_read queries worth knowing.
 * Each query was taken from a working frontend document (the file is named in
 * `source`) and rewritten into the language sidekick_read accepts: one query
 * operation, no fragments, no aliases, no directives. playbook-tool.test.ts
 * checks every query with assertQueryOnly and against the generated schema.
 */

export type ReadQuery = {
  title: string;
  /** One line: when the Sidekick should use it. */
  when: string;
  query: string;
  /** Example variables, shown next to the query. */
  variables?: Record<string, unknown>;
  /** Frontend document the shape was taken from (for maintainers, not shown). */
  source: string;
};

export const READ_QUERIES: ReadQuery[] = [
  {
    title: "Agents (list and search by name)",
    when: "Before proposing a new agent, to see whether one already does the job or could be extended. Drop the filter to list all.",
    source: "app/(application)/agents/queries.ts GET_AGENTS_INDEX",
    query: `query SidekickAgents($page: Int!, $limit: Int!, $filters: [FilterAgent]) {
  agentsPagination(page: $page, limit: $limit, filters: $filters, sort: { field: "updatedAt", direction: DESC }) {
    pageInfo { pageCount itemCount currentPage hasNextPage }
    items { id name description category model active rights_mode memory updatedAt }
  }
}`,
    variables: { page: 1, limit: 20, filters: [{ name: { contains: "offer" } }] },
  },
  {
    title: "One agent in full",
    when: "Before you change an agent, and whenever you describe how an agent is set up. `tools` lists its tools and sub-agents (entries with type \"agent\"); `skills` lists its skills.",
    source: "app/(application)/agents/edit/[id]/queries.ts GET_AGENT_EDITOR",
    query: `query SidekickAgent($id: ID!) {
  agentById(id: $id) {
    id name description category model
    instructions welcomemessage
    tools skills
    memory memory_config
    sandbox_enabled max_tool_steps
    rights_mode
    RBAC { type users { id rights } roles { id rights } }
    guest_access guest_auth_mode guest_has_password
    updatedAt
  }
}`,
    variables: { id: "<agent id>" },
  },
  {
    title: "Tools the platform ships",
    when: "To find a shipped tool or a sub-agent before suggesting a new skill action. `search` matches name and description; `type` \"agent\" marks another agent usable as a sub-agent.",
    source: "app/(application)/agents/edit/[id]/queries.ts GET_TOOLS_EDITOR",
    query: `query SidekickTools($search: String, $category: String, $limit: Int, $page: Int) {
  tools(search: $search, category: $category, limit: $limit, page: $page) {
    items { id name category description type }
    total page limit
  }
  toolCategories
}`,
    variables: { search: "email", limit: 50, page: 0 },
  },
  {
    title: "Skills",
    when: "Before writing a new skill, to see whether an existing one covers the job or part of it.",
    source: "app/(application)/skills/queries.ts GET_SKILLS_INDEX",
    query: `query SidekickSkills($page: Int!, $limit: Int!, $filters: [FilterSkill]) {
  skillsPagination(page: $page, limit: $limit, filters: $filters, sort: { field: "updatedAt", direction: DESC }) {
    pageInfo { pageCount itemCount currentPage hasNextPage }
    items { id name description tags usage_count rights_mode updatedAt }
  }
}`,
    variables: { page: 1, limit: 20, filters: [{ name: { contains: "quote" } }] },
  },
  {
    title: "Knowledge bases, and which agents search them",
    when: "For the Knowledge point: which knowledge bases exist, how full they are, and which agents already search each one (knowledgeAgents.contexts holds knowledge base ids).",
    source: "app/(application)/data/queries.ts GET_LIBRARY and app/(application)/agents/edit/[id]/queries.ts GET_CONTEXTS_EDITOR",
    query: `query SidekickKnowledgeBases {
  contexts {
    items { id name description fields item_count last_updated_at memoryBase { ok missing } }
  }
  knowledgeAgents { id name active contexts }
}`,
  },
  {
    title: "Items in one knowledge base",
    when: "To look at what a knowledge base actually holds before you rely on it. The field name is the knowledge base id followed by `_itemsPagination`; here `products` stands for that id.",
    source: "app/(application)/data/queries.ts GET_ITEMS",
    query: `query SidekickKnowledgeItems {
  products_itemsPagination(page: 1, limit: 10) {
    pageInfo { itemCount hasNextPage }
    items { id name description tags updatedAt }
  }
}`,
  },
  {
    title: "Memory bases",
    when: "For the Memory point: which memory bases exist, whether each is usable (`valid`), and which agents already use it.",
    source: "app/(application)/memory/queries.ts GET_MEMORY_BASES",
    query: `query SidekickMemoryBases {
  memoryBases {
    id name description valid missing
    agents { id name }
    stats { total public private contributors lastSavedAt }
  }
}`,
  },
  {
    title: "Roles",
    when: "For the Access point, to share an agent with a role. Each right column reads \"read\", \"write\" or empty.",
    source: "app/(application)/users/queries.ts GET_USER_ROLES",
    query: `query SidekickRoles($page: Int!, $limit: Int!) {
  rolesPagination(page: $page, limit: $limit) {
    pageInfo { itemCount hasNextPage }
    items { id name agents knowledge workflows api variables users evals }
  }
}`,
    variables: { page: 1, limit: 50 },
  },
  {
    title: "Users (search by email)",
    when: "For the Access point, to share an agent with named people. Needs the right to see users; if it fails, ask the user to share the agent on its Access section instead.",
    source: "app/(application)/users/queries.ts GET_USERS, filters as built in components/rbac.tsx",
    query: `query SidekickUsers($page: Int!, $limit: Int!, $filters: [FilterUser]) {
  usersPagination(page: $page, limit: $limit, filters: $filters) {
    pageInfo { itemCount hasNextPage }
    items { id name firstname lastname email role type }
  }
}`,
    variables: { page: 1, limit: 5, filters: [{ type: { ne: "api" } }, { email: { contains: "anna" } }] },
  },
  {
    title: "Models",
    when: "For the Model point. An agent's `model` is a `model_name` from this list; prefer active models that support function calling, and vision or PDF input when users will upload images or PDFs.",
    source: "app/(application)/agents/queries.ts GET_AGENT_LITELLM_CATALOG",
    query: `query SidekickModels {
  litellmCatalog {
    model_name active type brand
    max_input_tokens max_output_tokens
    supports_function_calling supports_vision supports_pdf_input
    input_cost_per_million_tokens output_cost_per_million_tokens
  }
}`,
  },
  {
    title: "Rerankers",
    when: "When you set the knowledge search reranker: its value is a reranker `id` from this list, or \"none\".",
    source: "src/graphql/schemas/index.ts (Query.rerankers)",
    query: `query SidekickRerankers {
  rerankers { items { id name description } }
}`,
  },
  {
    title: "Variables (names only)",
    when: "For the Secrets and variables point, to check whether a key a skill needs already exists. Ask for names only; never select `value`.",
    source: "app/(application)/agents/edit/[id]/queries.ts GET_VARIABLES_EDITOR",
    query: `query SidekickVariables($page: Int!, $limit: Int!, $filters: [FilterVariable]) {
  variablesPagination(page: $page, limit: $limit, filters: $filters) {
    pageInfo { itemCount hasNextPage }
    items { id name encrypted updatedAt }
  }
}`,
    variables: { page: 1, limit: 50 },
  },
];

const renderQuery = (q: ReadQuery): string =>
  [
    `### ${q.title}`,
    q.when,
    "```graphql",
    q.query,
    "```",
    ...(q.variables ? ["Variables, for example:", "```json", JSON.stringify(q.variables), "```"] : []),
  ].join("\n");

export const READING_THE_INSTANCE = `# Reading the instance

You read the instance with \`sidekick_read\`. It runs a GraphQL query as the current user, so you see exactly what they may see, and nothing you read can change anything.

## The rule: reuse before you build
Before you propose a new agent, skill, knowledge base or memory base, look for one that already exists. An existing part is already tested, already has its content, and the people who use it already know it; a near-copy splits the work and goes out of date. When you find something close, say what it is and ask whether to use it, extend it, or build new.

## How the tool behaves
- Send one query per call. One query may ask for several things at once (several top-level fields), which saves calls.
- Fragments, aliases and directives (\`@skip\`, \`@include\`) are refused. Select fields directly by their own names.
- Secret fields are never returned. Do not select \`value\` on variables; if you ever select \`value\` anywhere, select \`encrypted\` beside it or the query is refused.
- Results are cut at 40,000 characters. When that happens \`data\` is null and \`truncated\` is true, but \`result\` still holds the first 40,000 characters: check whether what you need is already there before you ask again. Otherwise ask again for fewer fields or a smaller page (\`limit\`), and page with \`page\`.
- An access error means the user may not see that thing. Do not try to get around it; tell the user what you could not read and who could help (an administrator).
- Lists come in pages. Start with a page of 20 and read further pages only when you need them. The \`tools\` list counts pages from 0 (its first page is \`page: 0\`), while every other list counts from 1.
- Filters on lists are an array of conditions that all must hold, for example \`[{ "name": { "contains": "offer" } }]\`. Searching by name is the reliable filter.

## Talking about what you found
Use the names people see on screen, not ids or field names. Say "the knowledge base Product manuals", not "context product_manuals"; say "shared with the Sales role", not "rights_mode roles". Keep ids for your tool calls.

## Queries worth knowing

${READ_QUERIES.map(renderQuery).join("\n\n")}
`;
