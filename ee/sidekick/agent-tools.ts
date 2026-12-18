/**
 * sidekick_agent_create and sidekick_agent_update: the Sidekick's agent write
 * tools. Both always ask for approval, and both read and write only as the
 * acting user through the GraphQL documents the agent editor itself sends, so
 * the editor's access checks and validation apply unchanged.
 */
import { z } from "zod";

import type { User } from "@EXULU_TYPES/models/user";
import { ExuluTool } from "@SRC/exulu/tool";
import { runGraphqlAs } from "@SRC/graphql/in-process";
import { postgresClient } from "@SRC/postgres/client";
import { connectorStore, waitsFor } from "@EE/connectors/store";
import { loadApprovedHosts } from "@EE/invoke-skills/skill-actions/approvals";
import { KB_EDITOR_TOOL_ID } from "@SRC/templates/tools/kb-editor-config";

import {
  AGENT_CHANGE_KEYS,
  AgentChangeError,
  agentChangesObject,
  applyAgentChanges,
  SEARCH_TOOL_ID,
  grantsKnowledgeWrite,
  touchesAccess,
  touchesUnattendedWrite,
  type AgentChangeRefs,
  type AgentChanges,
  type AgentToolEntry,
  type SidekickContext,
} from "./agent-changes";
import { isAccessRefusal, opError as fail } from "./op-output";
import { canReadVariables } from "./secret-store";
import { lookupVariableByName } from "./variable-lookup";

export type SidekickChangeOutput =
  | {
      type: "sidekick_changed";
      action: "created" | "updated";
      resource: { type: "agent"; id: string; label: string };
      changed: string[];
      result: string;
    }
  | { type: "sidekick_no_access"; result: string }
  | { type: "sidekick_blocked_unsaved"; resource: { type: string; id: string }; result: string }
  | { type: "sidekick_error"; result: string };

type Run = typeof runGraphqlAs;
type ActingUser = Parameters<Run>[0];

/* ---------------------------------------------------------------------------
 * GraphQL documents. Copied from the frontend agent editor with its feature
 * flags evaluated as they ship today (AGENT_FIREWALL_SUPPORTED = false,
 * AGENT_RBAC_TEAMS_SUPPORTED = false, AGENT_IMAGE_UPDATE_SUPPORTED = true),
 * with one deliberate difference: the agent read also selects RBAC.teams, so
 * an access change can send the existing team grants back unchanged (the
 * RBAC update deletes every grant kind the input leaves out).
 * - AGENT_EDITOR_FIELDS, GET_AGENT_EDITOR, UPDATE_AGENT_EDITOR and
 *   GET_TOOLS_EDITOR from app/(application)/agents/edit/[id]/queries.ts
 * - CREATE_AGENT from app/(application)/agents/queries.ts (used by
 *   agents/components/create-agent-dialog.tsx through useCreateAgent)
 * ------------------------------------------------------------------------- */

const AGENT_EDITOR_FIELDS = `
  id
  name
  model
  feedback
  suggestions_enabled
  sandbox_enabled
  max_tool_steps
  memory
  memory_config
  session_optimization
  instructions
  welcomemessage
  welcomemessage_translations
  defaultagent
  description
  active
  image
  animation_idle
  animation_responding
  tools
  skills
  providerName
  modelName
  maxContextLength
  authenticationInformation
  systemInstructions
  slug
  category
  streaming
  capabilities {
    text
    images
    files
    audio
    video
  }
  rights_mode
  RBAC {
    type
    users {
      id
      rights
    }
    roles {
      id
      rights
    }
    teams {
      id
      rights
    }
  }
  createdAt
  updatedAt
  guest_access
  guest_auth_mode
  guest_has_password
  guest_cover_image
  budget
`;

export const GET_AGENT_EDITOR = `
  query AgentEditorById($id: ID!) {
    agentById(id: $id) {
      ${AGENT_EDITOR_FIELDS}
    }
  }
`;

export const UPDATE_AGENT_EDITOR = `
  mutation UpdateAgentEditor(
    $id: ID!
    $name: String
    $feedback: Boolean
    $suggestions_enabled: Boolean
    $sandbox_enabled: Boolean
    $max_tool_steps: Float
    $model: String
    $description: String
    $welcomemessage: String
    $welcomemessage_translations: JSON
    $defaultagent: Boolean
    $memory: String
    $memory_config: JSON
    $session_optimization: JSON
    $instructions: String
    $rights_mode: String
    $animation_idle: String
    $animation_responding: String
    $category: String
    $tools: JSON
    $skills: JSON
    $active: Boolean
    $RBAC: RBACInput
    $image: String
    $guest_access: Boolean
    $guest_auth_mode: String
    $guest_password: String
    $guest_cover_image: String
  ) {
    agentsUpdateOneById(
      input: {
        name: $name
        feedback: $feedback
        suggestions_enabled: $suggestions_enabled
        sandbox_enabled: $sandbox_enabled
        max_tool_steps: $max_tool_steps
        model: $model
        description: $description
        welcomemessage: $welcomemessage
        welcomemessage_translations: $welcomemessage_translations
        defaultagent: $defaultagent
        memory: $memory
        memory_config: $memory_config
        session_optimization: $session_optimization
        category: $category
        instructions: $instructions
        animation_idle: $animation_idle
        animation_responding: $animation_responding
        rights_mode: $rights_mode
        active: $active
        tools: $tools
        skills: $skills
        RBAC: $RBAC
        image: $image
        guest_access: $guest_access
        guest_auth_mode: $guest_auth_mode
        guest_password: $guest_password
        guest_cover_image: $guest_cover_image
      }
      id: $id
    ) {
      item {
        id
        name
        description
        feedback
        suggestions_enabled
        sandbox_enabled
        max_tool_steps
        welcomemessage
        defaultagent
        instructions
        memory
        memory_config
        session_optimization
        category
        animation_idle
        animation_responding
        rights_mode
        active
        model
        image
        guest_access
        guest_auth_mode
        guest_has_password
        guest_cover_image
        RBAC {
          type
          users {
            id
            rights
          }
          roles {
            id
            rights
          }
        }
      }
    }
  }
`;

export const CREATE_AGENT = `
  mutation CreateAgentIndex(
    $name: String!
    $description: String!
    $rights_mode: String!
    $model: String
    $image: String
    $RBAC: RBACInput
  ) {
    agentsCreateOne(
      input: {
        name: $name
        description: $description
        rights_mode: $rights_mode
        model: $model
        image: $image
        RBAC: $RBAC
      }
    ) {
      item {
        id
        name
        description
        rights_mode
        RBAC {
          type
          users {
            id
            rights
          }
          roles {
            id
            rights
          }
        }
        createdAt
      }
    }
  }
`;

const GET_TOOLS_EDITOR = `
  query EditorTools($search: String, $category: String, $limit: Int, $page: Int) {
    tools(search: $search, category: $category, limit: $limit, page: $page) {
      items {
        id
        name
        category
        description
        config
        type
      }
      total
      page
      limit
    }
  }
`;

/** Reads used to resolve references as the acting user (not editor documents). */
const GET_SKILL_NAME = `query SidekickSkillName($id: ID!) { skillById(id: $id) { id name } }`;
const GET_AGENT_READABLE = `query SidekickAgentReadable($id: ID!) { agentById(id: $id) { id } }`;
const GET_CONTEXT_IDS = `query SidekickContextIds { contexts { items { id } } }`;

/** JSON columns the editor sends pre-stringified. */
const JSON_COLUMNS = new Set(["tools", "skills", "memory_config"]);

const noAccess = (result: string): SidekickChangeOutput => ({ type: "sidekick_no_access", result });

const NO_VARIABLES_ACCESS =
  "You cannot use stored keys on this instance. A person whose role may see variables, or a super admin, can set up web search for this agent.";

const fromErrors = (errors: Array<{ message: string }>, fallback: string): SidekickChangeOutput => {
  const message = errors[0]?.message ?? fallback;
  return isAccessRefusal(message) ? noAccess(message) : fail(message);
};

const toVariables = (id: string, patch: Record<string, any>): Record<string, unknown> => {
  const variables: Record<string, unknown> = { id };
  for (const [key, value] of Object.entries(patch)) {
    variables[key] = JSON_COLUMNS.has(key) && value !== null ? JSON.stringify(value) : value;
  }
  return variables;
};

/**
 * Paths of keys the schema does not declare, at any depth. zod strips them
 * silently, so the model would believe a change was made. Records
 * (knowledge.settings, memory.config, knowledge_editor.contexts) take free
 * keys; only their values are walked.
 */
const unknownChangePaths = (schema: z.ZodType, raw: unknown, path = ""): string[] => {
  let s: z.ZodType = schema;
  while (s instanceof z.ZodOptional || s instanceof z.ZodNullable) s = s.unwrap() as z.ZodType;
  if (s instanceof z.ZodArray && Array.isArray(raw)) {
    return raw.flatMap((item, i) => unknownChangePaths(s.element as z.ZodType, item, `${path}[${i}]`));
  }
  if (s instanceof z.ZodRecord && raw && typeof raw === "object" && !Array.isArray(raw)) {
    return Object.entries(raw).flatMap(([key, value]) => unknownChangePaths(s.valueType as z.ZodType, value, path ? `${path}.${key}` : key));
  }
  if (!(s instanceof z.ZodObject) || !raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const shape = s.shape as Record<string, z.ZodType>;
  return Object.entries(raw).flatMap(([key, value]) => {
    const at = path ? `${path}.${key}` : key;
    const field = shape[key];
    return field ? unknownChangePaths(field, value, at) : [at];
  });
};

const unknownKeysMessage = (paths: string[]): string =>
  `Unknown change key${paths.length > 1 ? "s" : ""}: ${paths.join(", ")}. Nothing was changed; top-level keys allowed: ${AGENT_CHANGE_KEYS.join(", ")}.`;

const zodMessage = (error: z.ZodError): string =>
  error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");

const idsOf = (value: unknown): Set<string> => {
  let list = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      list = [];
    }
  }
  return new Set((Array.isArray(list) ? list : []).map((e: any) => String(e?.id)));
};

/**
 * Resolves, as the acting user, what the pure step needs: catalog entries for
 * tools to add, names of skills to attach, the knowledge base ids. Returns an
 * output instead when a reference is not readable.
 */
const resolveRefs = async (
  run: Run,
  user: ActingUser,
  current: Record<string, any>,
  c: AgentChanges,
): Promise<{ refs: AgentChangeRefs } | { output: SidekickChangeOutput }> => {
  const refs: AgentChangeRefs = {};
  const presentTools = idsOf(current.tools);

  if (c.tools?.web_search) {
    if (!canReadVariables(user as User)) return { output: noAccess(NO_VARIABLES_ACCESS) };
    const found = await lookupVariableByName(run, user as User, c.tools.web_search.variable);
    if ("errors" in found) return { output: fromErrors(found.errors, "Could not look up the variable.") };
    refs.webSearchVariableExists = found.exists;
  }

  const toAdd = (c.tools?.enable ?? []).filter((id) => !presentTools.has(id));
  const needsSearchEntry = !!c.knowledge && !presentTools.has(SEARCH_TOOL_ID);
  const needsEditorEntry = !!c.knowledge_editor && !presentTools.has(KB_EDITOR_TOOL_ID);
  if (toAdd.length || needsSearchEntry || needsEditorEntry) {
    const catalog = await run(user, GET_TOOLS_EDITOR, { limit: 1000 });
    if (catalog.errors?.length) return { output: fromErrors(catalog.errors, "Could not read the tool list.") };
    const items = ((catalog.data?.tools as any)?.items ?? []) as any[];
    refs.tools = {};
    const wanted = [...toAdd, ...(needsSearchEntry ? [SEARCH_TOOL_ID] : []), ...(needsEditorEntry ? [KB_EDITOR_TOOL_ID] : [])];
    for (const id of wanted) {
      const item = items.find((t) => t?.id === id);
      if (!item) continue; // applyAgentChanges reports it as unknown
      if (item.category === "sidekick") return { output: fail(`${id} belongs to the Sidekick and cannot be added to an agent.`) };
      if (item.type === "agent") {
        const readable = await run(user, GET_AGENT_READABLE, { id });
        if (readable.errors?.length || !readable.data?.agentById) return { output: noAccess(`You have no access to the agent ${id}.`) };
      }
      const entry: AgentToolEntry = {
        id: item.id,
        type: item.type,
        name: item.name,
        config: (Array.isArray(item.config) ? item.config : []).map((row: any) => ({ name: row.name, variable: "", type: row.type })),
      };
      refs.tools[id] = entry;
    }
  }

  const presentSkills = idsOf(current.skills);
  const toAttach = (c.skills?.attach ?? []).filter((id) => !presentSkills.has(id));
  if (toAttach.length) {
    refs.skillNames = {};
    for (const id of toAttach) {
      const skill = await run(user, GET_SKILL_NAME, { id });
      const found = skill.data?.skillById as { name?: string } | null | undefined;
      if (skill.errors?.length || !found) return { output: noAccess(`You have no access to the skill ${id}, or it does not exist.`) };
      refs.skillNames[id] = String(found.name ?? id);
    }
  }

  const connectorRefs = [...(c.connectors?.attach ?? []).map((a) => a.id), ...(c.connectors?.detach ?? [])];
  if (connectorRefs.length) {
    const { db } = await postgresClient();
    const approved = (await loadApprovedHosts(db)).map((h) => h.host);
    refs.connectors = {};
    for (const ref of new Set(connectorRefs)) {
      const connector = await connectorStore.get(db, ref);
      if (!connector) continue; // applyAgentChanges reports an unknown one to attach
      refs.connectors[ref] = {
        id: connector.id,
        name: connector.name,
        waitsFor: waitsFor(connector, approved),
        tools: Object.entries(connector.tools)
          .filter(([, t]) => t.enabled && !t.changed)
          .map(([name]) => name),
      };
    }
  }

  if (c.knowledge?.contexts || c.knowledge_editor) {
    const contexts = await run(user, GET_CONTEXT_IDS);
    if (contexts.errors?.length) return { output: fromErrors(contexts.errors, "Could not read the knowledge bases.") };
    refs.contextIds = (((contexts.data?.contexts as any)?.items ?? []) as any[]).map((ctx) => String(ctx.id));
  }
  return { refs };
};

const applyOrFail = (
  current: Record<string, any>,
  c: AgentChanges,
  refs: AgentChangeRefs,
): { patch: Record<string, any>; changed: string[] } | { output: SidekickChangeOutput } => {
  try {
    return applyAgentChanges(current, c, refs);
  } catch (e) {
    if (e instanceof AgentChangeError) return { output: fail(e.message) };
    throw e;
  }
};

const readAgent = async (
  run: Run,
  user: ActingUser,
  id: string,
): Promise<{ agent: Record<string, any> } | { output: SidekickChangeOutput }> => {
  const read = await run(user, GET_AGENT_EDITOR, { id });
  if (read.errors?.length) return { output: fromErrors(read.errors, "Could not read the agent.") };
  const agent = read.data?.agentById as Record<string, any> | null | undefined;
  if (!agent) return { output: noAccess(`You have no access to the agent ${id}, or it does not exist.`) };
  return { agent };
};

/**
 * The tool ids stored on one agent, read straight from `agents.tools`.
 *
 * A deliberate, narrow exception to "the Sidekick reads only through GraphQL":
 * the agent read the tools use hydrates `tools` for the acting user and
 * leaves out entries they cannot see (sub-agents not shared with them, see
 * src/graphql/utilities/sanitize-and-hydrate-fields.ts). Writing that list
 * back would silently drop those entries, and GraphQL offers no way to see
 * that anything is missing. So this reads exactly one column of one row, for
 * an agent the user has just read through the access-checked GraphQL path,
 * only to compare ids; nothing from it reaches the model or the write.
 */
export const readStoredToolIds = async (agentId: string): Promise<string[]> => {
  const { db } = await postgresClient();
  const row = await db("agents").where({ id: agentId }).first("tools");
  return [...idsOf(row?.tools)];
};

export const HIDDEN_PARTS_MESSAGE =
  "This agent uses parts you cannot see, so its tools and knowledge cannot be changed here; nothing was changed. Ask an owner of the agent to make this change.";

const CHANGES_DESCRIPTION =
  "Only the fields to change. tools.enable/disable take shipped tool ids and agent ids (sub-agents). skills.attach/detach take skill ids. connectors.attach ({ id, tools? }) and connectors.detach take connector names; only a ready connector can be attached. knowledge writes the agent's knowledge search: contexts (the knowledge bases to search), glossary (replaces it), settings (by row name). knowledge_editor sets which knowledge bases the agent may create or update items in. tools.web_search ({ provider, variable }) names the stored variable that holds the search key; it is required when internet_search is switched on, and never switches on automatic web search.";

export const createSidekickAgentTools = (
  deps: {
    approvedTools?: string[];
    context?: SidekickContext;
    run?: Run;
    /** Stored tool ids of an agent; see readStoredToolIds. Update only. */
    readStoredToolIds?: (agentId: string) => Promise<string[]>;
  } = {},
): ExuluTool[] => {
  const run = deps.run ?? runGraphqlAs;
  const storedToolIds = deps.readStoredToolIds ?? readStoredToolIds;
  const approvedTools = deps.approvedTools ?? [];

  const updateInput = z.object({
    agentId: z.string().min(1).describe("The id of the agent to change."),
    changes: agentChangesObject.describe(CHANGES_DESCRIPTION),
  });
  const createInput = z.object({
    changes: agentChangesObject
      .extend({ name: z.string().min(1).describe("The new agent's name.") })
      .describe(CHANGES_DESCRIPTION + " name is required."),
  });

  const update = new ExuluTool({
    id: "sidekick_agent_update",
    name: "sidekick_agent_update",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    alwaysAskWhen: (input) => {
      const { agentId, changes } = (input ?? {}) as { agentId?: string; changes?: AgentChanges };
      const c = changes ?? {};
      return touchesAccess(c) || touchesUnattendedWrite(c) || grantsKnowledgeWrite(c) || !approvedTools.includes(`tool-sidekick_agent_update:${agentId}`);
    },
    description:
      "Change an existing agent as the current user, after their approval. Send only the fields to change; the change is applied to the agent as it is when approved. Refused when the agent has unsaved edits on screen.",
    inputSchema: updateInput,
    execute: async (params: any): Promise<SidekickChangeOutput> => {
      const { user } = params;
      if (!user?.id) return fail("Changing an agent requires a signed-in user.");
      const unknown = unknownChangePaths(agentChangesObject, params.changes);
      if (unknown.length) return fail(unknownKeysMessage(unknown));
      const parsed = updateInput.safeParse({ agentId: params.agentId, changes: params.changes });
      if (!parsed.success) return fail(zodMessage(parsed.error));
      const { agentId, changes } = parsed.data;

      if (deps.context?.dirty?.some((d) => d.type === "agent" && d.id === agentId)) {
        return {
          type: "sidekick_blocked_unsaved",
          resource: { type: "agent", id: agentId },
          result: "This agent has unsaved edits on screen. Ask the user to save or discard them first; nothing was changed.",
        };
      }

      const read = await readAgent(run, user, agentId);
      if ("output" in read) return read.output;
      const resolved = await resolveRefs(run, user, read.agent, changes);
      if ("output" in resolved) return resolved.output;
      const applied = applyOrFail(read.agent, changes, resolved.refs);
      if ("output" in applied) return applied.output;

      const label = String(applied.patch.name ?? read.agent.name ?? agentId);
      const resource = { type: "agent" as const, id: agentId, label };
      if (!applied.changed.length) {
        return { type: "sidekick_changed", action: "updated", resource, changed: [], result: `Agent "${label}" already has these values; nothing was changed.` };
      }
      if ("tools" in applied.patch) {
        // The patch carries the whole tool list as this user sees it; refuse
        // rather than drop stored entries the read left out.
        const visible = idsOf(read.agent.tools);
        const stored = await storedToolIds(agentId);
        if (stored.some((id) => !visible.has(id))) return fail(HIDDEN_PARTS_MESSAGE);
      }
      const outcome = await run(user, UPDATE_AGENT_EDITOR, toVariables(agentId, applied.patch));
      if (outcome.errors?.length) return fromErrors(outcome.errors, "The update failed.");
      return {
        type: "sidekick_changed",
        action: "updated",
        resource,
        changed: applied.changed,
        result: `Updated agent "${label}": ${applied.changed.join(", ")}.`,
      };
    },
  });

  const create = new ExuluTool({
    id: "sidekick_agent_create",
    name: "sidekick_agent_create",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    alwaysAskWhen: () => true,
    description:
      "Create a new agent as the current user, after their approval. It is private to the user, who gets write access. Any further fields in `changes` are applied to the new agent right after.",
    inputSchema: createInput,
    execute: async (params: any): Promise<SidekickChangeOutput> => {
      const { user } = params;
      if (!user?.id) return fail("Creating an agent requires a signed-in user.");
      const unknown = unknownChangePaths(agentChangesObject, params.changes);
      if (unknown.length) return fail(unknownKeysMessage(unknown));
      const parsed = createInput.safeParse({ changes: params.changes });
      if (!parsed.success) return fail(zodMessage(parsed.error));
      const { name, description, model, ...rest } = parsed.data.changes;
      const creator = { id: String(user.id), rights: "write" as const };
      const follow: AgentChanges = { ...rest };
      if (follow.access?.users) {
        // The creator keeps write access whatever else the change shares.
        follow.access = { ...follow.access, users: [...follow.access.users.filter((u) => u.id !== creator.id), creator] };
      }
      const hasFollow = Object.keys(follow).length > 0;

      // Resolve and validate everything before creating, so a bad change
      // creates nothing.
      let refs: AgentChangeRefs = {};
      if (hasFollow) {
        const resolved = await resolveRefs(run, user, {}, follow);
        if ("output" in resolved) return resolved.output;
        refs = resolved.refs;
        const dryRun = applyOrFail({}, follow, refs);
        if ("output" in dryRun) return dryRun.output;
      }

      const created = await run(user, CREATE_AGENT, {
        name,
        description: description ?? "",
        rights_mode: "private",
        model,
        RBAC: { users: [creator], roles: [] },
      });
      if (created.errors?.length) return fromErrors(created.errors, "Creating the agent failed.");
      const item = (created.data?.agentsCreateOne as any)?.item;
      const id = item?.id != null ? String(item.id) : "";
      if (!id) return fail("Creating the agent failed: no id was returned.");
      const resource = { type: "agent" as const, id, label: name };

      const changed = new Set<string>(["name"]);
      if (description !== undefined) changed.add("description");
      if (model !== undefined) changed.add("model");

      if (hasFollow) {
        const partial = (why: string) => fail(`Agent "${name}" was created (id ${id}), but the remaining changes were not applied: ${why}`);
        const read = await readAgent(run, user, id);
        if ("output" in read) return partial(read.output.result);
        const applied = applyOrFail(read.agent, follow, refs);
        if ("output" in applied) return partial(applied.output.result);
        if (applied.changed.length) {
          const outcome = await run(user, UPDATE_AGENT_EDITOR, toVariables(id, applied.patch));
          if (outcome.errors?.length) return partial(outcome.errors[0]?.message ?? "the update failed.");
          applied.changed.forEach((key) => changed.add(key));
        }
      }

      const list = AGENT_CHANGE_KEYS.filter((key) => changed.has(key));
      return {
        type: "sidekick_changed",
        action: "created",
        resource,
        changed: list,
        result: `Created agent "${name}" (id ${id}): ${list.join(", ")}.`,
      };
    },
  });

  return [create, update];
};
