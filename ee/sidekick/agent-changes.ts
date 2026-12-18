/**
 * Pure: turn a Sidekick change request plus the agent as it is now into the
 * variables of the editor's update mutation. No I/O here; the tools in
 * agent-tools.ts read the agent and the references as the acting user and send
 * the result through the same GraphQL mutation the editor uses.
 */
import { z } from "zod";

import { KB_EDITOR_TOOL_ID } from "@SRC/templates/tools/kb-editor-config";
import { WEB_SEARCH_PROVIDERS, type WebSearchProviderId } from "@SRC/templates/tools/web-search/types";

/** Request body field sent with every Sidekick message (contract between the repos). */
export type SidekickContext = {
  route: string;
  entity?: { type: "agent" | "skill" | "context" | "routine" | "eval_set"; id: string; label?: string };
  dirty?: Array<{ type: string; id: string }>;
  language?: string;
};

type Rights = "read" | "write";

export type AgentChanges = {
  name?: string;
  description?: string;
  category?: string;
  instructions?: string;
  welcomemessage?: string;
  model?: string;
  sandbox_enabled?: boolean;
  /** Thumbs up / down under the agent's answers ("Feedback collection"). */
  feedback?: boolean;
  max_tool_steps?: number;
  tools?: { enable?: string[]; disable?: string[]; web_search?: { provider?: WebSearchProviderId; variable: string } };
  skills?: { attach?: string[]; detach?: string[] };
  connectors?: { attach?: Array<{ id: string; tools?: string[] }>; detach?: string[] };
  knowledge?: { contexts?: string[]; glossary?: Array<{ term: string; meaning: string }>; settings?: Record<string, unknown> };
  knowledge_editor?: { contexts: Record<string, { create: boolean; update: boolean }>; skip_approval?: boolean };
  memory?: { context: string | null; config?: Record<string, unknown> };
  access?: {
    rights_mode: "private" | "users" | "roles" | "public";
    users?: Array<{ id: string; rights: Rights }>;
    roles?: Array<{ id: string; rights: Rights }>;
  };
  guest_access?: { enabled: boolean; mode?: "public" | "email" };
};

/*
 * The config rows of the `agentic_context_search` entry. Together the two
 * constants mirror the frontend
 * `app/(application)/agents/edit/[id]/components/knowledge-search/config-schema.ts`
 * (`serializeWizardConfig`, 16 entries) and the tool's own declaration in
 * `ee/agentic-retrieval/pipeline/index.ts`. Keep the three in sync.
 */

/** Scalar rows `knowledge.settings` may write, with the row type each is stored as. */
export const KNOWLEDGE_SEARCH_SCALAR_KEYS = {
  instructions: "string",
  reranker: "string",
  utility_model: "string",
  max_steps: "number",
  managed_context: "boolean",
  require_preselected_contexts: "boolean",
  logging: "boolean",
  project_search: "boolean",
  show_sources_to_external_users: "boolean",
  suppress_duplicate_passages: "boolean",
} as const satisfies Record<string, "string" | "number" | "boolean">;

/**
 * JSON rows: known, but not writable through `knowledge.settings` in this
 * release (a partial object would wipe sibling keys, and an invalid one is
 * silently replaced by defaults). `vocabulary` and `knowledge_bases` are
 * reached only through `knowledge.glossary` and `knowledge.contexts`.
 */
export const KNOWLEDGE_SEARCH_JSON_KEYS = ["knowledge_bases", "routing", "vocabulary", "memory", "tuning", "claim_check"] as const;

const idList = z.array(z.string().min(1));
const grant = z.object({ id: z.string().min(1), rights: z.enum(["read", "write"]) });

export const agentChangesObject = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  category: z.string().optional(),
  instructions: z.string().max(40000).optional(),
  welcomemessage: z.string().optional(),
  model: z.string().min(1).optional(),
  sandbox_enabled: z.boolean().optional(),
  feedback: z.boolean().optional(),
  max_tool_steps: z.number().int().min(0).max(50).optional(),
  tools: z
    .object({
      enable: idList.optional(),
      disable: idList.optional(),
      web_search: z
        .object({
          provider: z.enum(WEB_SEARCH_PROVIDERS).optional().describe("The search service the key belongs to; perplexity when left out."),
          variable: z.string().min(1).max(100).describe("The NAME of an existing stored variable that holds the key, never the key itself."),
        })
        .optional()
        .describe("Sets the key and provider of the internet_search tool. Needed whenever internet_search is switched on."),
    })
    .optional()
    .describe("Shipped tool ids and agent ids (sub-agents) to switch on or off."),
  skills: z.object({ attach: idList.optional(), detach: idList.optional() }).optional().describe("Skill ids."),
  connectors: z
    .object({
      attach: z
        .array(
          z.object({
            id: z.string().min(1).describe("The connector's name or id."),
            tools: z
              .array(z.string().min(1))
              .min(1)
              .optional()
              .describe("Only these reviewed tools, at least one. Leave it out for every reviewed tool; an empty list is refused."),
          }),
        )
        .optional(),
      detach: idList.optional().describe("Connector names or ids."),
    })
    .optional()
    .describe("Connectors (remote servers each person signs in to) to switch on or off for the agent. Only connectors that are ready can be attached."),
  knowledge: z
    .object({
      contexts: idList
        .min(1)
        .optional()
        .describe(
          "The knowledge base ids to search (at least one); every other knowledge base you can see is switched off. To remove knowledge search, use tools.disable: [\"agentic_context_search\"].",
        ),
      glossary: z.array(z.object({ term: z.string().min(1), meaning: z.string() })).optional().describe("Replaces the glossary."),
      settings: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          `Scalar knowledge search settings by row name. Allowed keys: ${Object.keys(KNOWLEDGE_SEARCH_SCALAR_KEYS).join(", ")}. The JSON settings (${KNOWLEDGE_SEARCH_JSON_KEYS.join(", ")}) cannot be changed here; use glossary and contexts.`,
        ),
    })
    .optional(),
  knowledge_editor: z
    .object({
      contexts: z
        .record(z.string(), z.object({ create: z.boolean(), update: z.boolean() }))
        .describe(
          "Replaces the knowledge bases (by context id) the agent may write to, with what it may do in each. A knowledge base with create and update both false, or left out, gets no write access.",
        ),
      skip_approval: z
        .boolean()
        .optional()
        .describe("true lets the agent save to these knowledge bases without asking in the chat. Omitted keeps the current setting."),
    })
    .optional()
    .describe("The agent's knowledge base editor: which knowledge bases it may create or update items in."),
  memory: z
    .object({
      context: z.string().min(1).nullable().describe("The memory base (context id) to attach, or null to detach."),
      config: z.record(z.string(), z.unknown()).optional().describe("Memory settings, merged over the current ones."),
    })
    .optional(),
  access: z
    .object({
      rights_mode: z.enum(["private", "users", "roles", "public"]),
      users: z.array(grant).optional().describe("Replaces the user grants; omitted keeps them."),
      roles: z.array(grant).optional().describe("Replaces the role grants; omitted keeps them."),
    })
    .optional(),
  guest_access: z
    .object({
      enabled: z.boolean(),
      mode: z.enum(["public", "email"]).optional().describe("public: anyone with the link; email: guests sign in with their email."),
    })
    .optional(),
});

export const agentChangesSchema: z.ZodType<AgentChanges> = agentChangesObject;

/** The top-level keys of AgentChanges, in the order `changed` reports them. */
export const AGENT_CHANGE_KEYS = Object.keys(agentChangesObject.shape) as Array<keyof AgentChanges>;

type ScalarKey = keyof typeof KNOWLEDGE_SEARCH_SCALAR_KEYS;
type RowName = ScalarKey | (typeof KNOWLEDGE_SEARCH_JSON_KEYS)[number];

export const SEARCH_TOOL_ID = "agentic_context_search";
export const WEB_SEARCH_TOOL_ID = "internet_search";

/** A change the agent cannot take; the message is meant for the model. */
export class AgentChangeError extends Error {}

export type AgentToolEntry = {
  id: string;
  type: string;
  name?: string;
  config: Array<{ name: string; variable: unknown; type: string; [k: string]: unknown }>;
  [k: string]: unknown;
};

/** What the tools resolved as the acting user before the pure step. */
export type AgentChangeRefs = {
  /** Tool entries to add, by id, in the shape the editor stores. */
  tools?: Record<string, AgentToolEntry>;
  /** Skill names by id, for skills the user can read. */
  skillNames?: Record<string, string>;
  /**
   * Connectors by the name or id the change used: the real id and name, what each still waits
   * for (empty = ready) and its tools that are reviewed and switched on.
   */
  connectors?: Record<string, { id: string; name: string; waitsFor: string[]; tools: string[] }>;
  /** Every knowledge base id the user can see; the ones not chosen are switched off. */
  contextIds?: string[];
  /** Whether the variable named in tools.web_search exists for the user. */
  webSearchVariableExists?: boolean;
};

export const touchesAccess = (c: AgentChanges): boolean => c?.access !== undefined || c?.guest_access !== undefined;

/** True when the change lets the agent write to knowledge bases without asking. */
export const touchesUnattendedWrite = (c: AgentChanges): boolean => c?.knowledge_editor?.skip_approval === true;

/**
 * True when the change grants create or update on at least one knowledge base.
 * Always asks again: on an agent that already writes without asking, a new
 * grant extends unattended writing even when skip_approval is left out.
 */
export const grantsKnowledgeWrite = (c: AgentChanges): boolean =>
  Object.values(c?.knowledge_editor?.contexts ?? {}).some((p) => p?.create === true || p?.update === true);

const SCALAR_KEYS = [
  "name",
  "description",
  "category",
  "instructions",
  "welcomemessage",
  "model",
  "sandbox_enabled",
  "feedback",
  "max_tool_steps",
] as const;

const parseJson = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  if (value === "") return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return Symbol.for("unparseable");
  }
};

const isRecord = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads a json list column; absent → [], anything else unreadable → throws. */
const asList = <T>(value: unknown, what: string): T[] => {
  const parsed = parseJson(value);
  if (parsed === undefined || parsed === null) return [];
  if (Array.isArray(parsed)) return parsed as T[];
  throw new AgentChangeError(`The stored ${what} are not readable JSON; change them in the editor.`);
};

/** Reads a json row or column as an object; absent → {}, unreadable → throws. */
const asObject = (value: unknown, what: string): Record<string, any> => {
  const parsed = parseJson(value);
  if (parsed === undefined || parsed === null) return {};
  if (isRecord(parsed)) return parsed;
  throw new AgentChangeError(`The stored ${what} is not readable JSON; change it in the editor.`);
};

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const serializeSetting = (key: ScalarKey, value: unknown): string => {
  const type = KNOWLEDGE_SEARCH_SCALAR_KEYS[key];
  const bad = (expected: string) => new AgentChangeError(`Knowledge setting "${key}" must be ${expected}.`);
  switch (type) {
    case "string":
      if (typeof value !== "string") throw bad("a string");
      return value;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) throw bad("a number");
      return String(value);
    case "boolean":
      if (typeof value !== "boolean") throw bad("true or false");
      return value ? "true" : "false";
  }
};

const upsertRow = (entry: AgentToolEntry, name: RowName, variable: string): void => {
  const type = (KNOWLEDGE_SEARCH_SCALAR_KEYS as Record<string, string>)[name] ?? "json";
  const index = entry.config.findIndex((row) => row.name === name);
  if (index >= 0) entry.config[index] = { ...entry.config[index]!, variable, type };
  else entry.config.push({ name, variable, type });
};

const rowValue = (entry: AgentToolEntry, name: RowName): unknown => entry.config.find((row) => row.name === name)?.variable;

const defaultKbProfile = (enabled: boolean) => ({ enabled, kind: "documents", instructions: "", overrides: {} });

const applyKnowledge = (
  tools: AgentToolEntry[],
  knowledge: NonNullable<AgentChanges["knowledge"]>,
  refs: AgentChangeRefs,
): AgentToolEntry[] => {
  const settings = knowledge.settings ?? {};
  const jsonRows = Object.keys(settings).filter((key) => (KNOWLEDGE_SEARCH_JSON_KEYS as readonly string[]).includes(key));
  if (jsonRows.length) {
    throw new AgentChangeError(
      `The knowledge search setting${jsonRows.length > 1 ? "s" : ""} ${jsonRows.join(", ")} cannot be changed through the Sidekick in this release; change ${jsonRows.length > 1 ? "them" : "it"} in the agent editor. The glossary and the knowledge bases have their own keys (knowledge.glossary, knowledge.contexts).`,
    );
  }
  const undeclared = Object.keys(settings).filter((key) => !Object.prototype.hasOwnProperty.call(KNOWLEDGE_SEARCH_SCALAR_KEYS, key));
  if (undeclared.length) {
    throw new AgentChangeError(
      `Unknown knowledge search setting${undeclared.length > 1 ? "s" : ""}: ${undeclared.join(", ")}. Allowed: ${Object.keys(KNOWLEDGE_SEARCH_SCALAR_KEYS).join(", ")}.`,
    );
  }
  if (knowledge.contexts && knowledge.contexts.length === 0) {
    throw new AgentChangeError(
      'knowledge.contexts needs at least one knowledge base. To remove knowledge search, use tools.disable: ["agentic_context_search"].',
    );
  }
  if (knowledge.contexts && refs.contextIds) {
    const known = new Set(refs.contextIds);
    const unknown = knowledge.contexts.filter((id) => !known.has(id));
    if (unknown.length) throw new AgentChangeError(`Unknown knowledge base id: ${unknown.join(", ")}.`);
  }
  if (!knowledge.contexts && !knowledge.glossary && !Object.keys(settings).length) return tools;

  const next = [...tools];
  let index = next.findIndex((t) => t.id === SEARCH_TOOL_ID);
  if (index < 0) {
    const base = refs.tools?.[SEARCH_TOOL_ID];
    next.push(base ? structuredClone(base) : { id: SEARCH_TOOL_ID, type: "context", name: "Context Search", config: [] });
    index = next.length - 1;
  }
  const current = next[index]!;
  const entry: AgentToolEntry = { ...current, config: (Array.isArray(current.config) ? current.config : []).map((row) => ({ ...row })) };

  for (const [key, value] of Object.entries(settings)) {
    upsertRow(entry, key as ScalarKey, serializeSetting(key as ScalarKey, value));
  }
  if (knowledge.glossary) {
    const vocabulary = asObject(rowValue(entry, "vocabulary"), "vocabulary");
    upsertRow(entry, "vocabulary", JSON.stringify({ ...vocabulary, glossary: knowledge.glossary }));
  }
  if (knowledge.contexts) {
    const profiles = asObject(rowValue(entry, "knowledge_bases"), "knowledge base selection");
    const chosen = new Set(knowledge.contexts);
    const visible = refs.contextIds ? new Set(refs.contextIds) : undefined;
    const ids = new Set([...Object.keys(profiles), ...(refs.contextIds ?? []), ...knowledge.contexts]);
    const updated: Record<string, unknown> = {};
    for (const id of ids) {
      // A knowledge base the acting user cannot see is left exactly as it is.
      if (visible && !visible.has(id) && !chosen.has(id)) {
        updated[id] = profiles[id];
        continue;
      }
      const enabled = chosen.has(id);
      updated[id] = isRecord(profiles[id]) ? { ...profiles[id], enabled } : defaultKbProfile(enabled);
    }
    upsertRow(entry, "knowledge_bases", JSON.stringify(updated));
  }
  next[index] = entry;
  return next;
};

/**
 * Writes the `knowledge_base_editor` entry the way the editor's panel does
 * (kb-editing-config-panel.tsx): `knowledge_bases` as a JSON string of the
 * granted contexts, `skip_approval` as "true"/"false". Grants stored for
 * knowledge bases the acting user cannot see are kept as they are.
 */
const applyKnowledgeEditor = (
  tools: AgentToolEntry[],
  editor: NonNullable<AgentChanges["knowledge_editor"]>,
  refs: AgentChangeRefs,
): AgentToolEntry[] => {
  const visible = new Set(refs.contextIds ?? []);
  const unknown = Object.keys(editor.contexts).filter((id) => !visible.has(id));
  if (unknown.length) throw new AgentChangeError(`Unknown knowledge base id: ${unknown.join(", ")}.`);

  const next = [...tools];
  let index = next.findIndex((t) => t.id === KB_EDITOR_TOOL_ID);
  if (index < 0) {
    const base = refs.tools?.[KB_EDITOR_TOOL_ID];
    if (!base) throw new AgentChangeError(`The knowledge base editor (${KB_EDITOR_TOOL_ID}) is not available on this instance.`);
    next.push(structuredClone(base));
    index = next.length - 1;
  }
  const current = next[index]!;
  const entry: AgentToolEntry = { ...current, config: (Array.isArray(current.config) ? current.config : []).map((row) => ({ ...row })) };
  // parseKbEditorConfig reads `value` before `variable`; a stale `value`
  // would hide what is written here, so it is dropped.
  const upsert = (name: string, variable: string, type: string) => {
    const at = entry.config.findIndex((row) => row.name === name);
    if (at >= 0) {
      const { value: _stale, ...rest } = entry.config[at]!;
      entry.config[at] = { ...rest, variable, type };
    } else entry.config.push({ name, variable, type });
  };

  // Read as parseKbEditorConfig reads it (`value` before `variable`), so the
  // grants kept here are the grants the agent really has.
  const storedRow = entry.config.find((row) => row.name === "knowledge_bases");
  const stored = asObject(storedRow?.value ?? storedRow?.variable, "knowledge base editor selection");
  const requested = Object.fromEntries(
    Object.entries(editor.contexts)
      .filter(([, p]) => p.create || p.update)
      .map(([id, p]) => [id, { create: p.create, update: p.update }]),
  );
  // Stored order first, so the same grants in another order change nothing.
  const granted: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(stored)) {
    if (!visible.has(id)) granted[id] = value;
    else if (Object.hasOwn(requested, id)) granted[id] = requested[id];
  }
  for (const [id, value] of Object.entries(requested)) {
    if (!Object.hasOwn(granted, id)) granted[id] = value;
  }
  upsert("knowledge_bases", JSON.stringify(granted), "json");
  if (editor.skip_approval !== undefined) upsert("skip_approval", editor.skip_approval ? "true" : "false", "boolean");

  next[index] = entry;
  return next;
};

const normalizeGrants = (list: unknown): Array<{ id: string; rights: string }> =>
  (Array.isArray(list) ? list : []).map((g: any) => ({ id: String(g?.id), rights: String(g?.rights) }));

const sortedGrants = (list: Array<{ id: string; rights: string }>) =>
  [...list].sort((a, b) => `${a.id}:${a.rights}`.localeCompare(`${b.id}:${b.rights}`));

/**
 * Stores the provider and key rows of the internet_search entry. A saved agent
 * may still hold the older `perplexity_api_key` row; it is replaced by
 * `api_key`. The other rows (automatic_web_search, the domain filter) stay.
 */
const applyWebSearch = (
  tools: AgentToolEntry[],
  ws: { provider?: WebSearchProviderId; variable: string },
  refs: AgentChangeRefs,
): AgentToolEntry[] => {
  const at = tools.findIndex((t) => t.id === WEB_SEARCH_TOOL_ID);
  if (at < 0) {
    throw new AgentChangeError(
      `tools.web_search needs ${WEB_SEARCH_TOOL_ID} on the agent. Add it to tools.enable in the same change.`,
    );
  }
  if (refs.webSearchVariableExists !== true) {
    throw new AgentChangeError(
      `There is no variable named "${ws.variable}". Ask the person for the key first with sidekick_request_secret, then name the variable it returns. Nothing was changed.`,
    );
  }
  const current = tools[at]!;
  const rows = (Array.isArray(current.config) ? current.config : []).map((row) => ({ ...row }));
  const upsert = (name: string, variable: string, type: string) => {
    const old = name === "api_key" ? rows.findIndex((r) => r.name === "perplexity_api_key") : -1;
    const own = rows.findIndex((r) => r.name === name);
    const index = own >= 0 ? own : old;
    // A stale `value` would hide what is written here, so it is dropped.
    if (index >= 0) {
      const { value: _stale, ...rest } = rows[index]!;
      rows[index] = { ...rest, name, variable, type };
    } else rows.push({ name, variable, type });
  };
  // Keep the agent's provider on a key-only change; perplexity for a new entry.
  const storedProvider = rows.find((r) => r.name === "provider")?.variable;
  const fallback = typeof storedProvider === "string" && storedProvider !== "" ? storedProvider : "perplexity";
  upsert("provider", ws.provider ?? fallback, "string");
  upsert("api_key", ws.variable, "variable");
  const kept = rows.filter((r) => r.name !== "perplexity_api_key");
  const next = [...tools];
  next[at] = { ...current, config: kept };
  return next;
};

/**
 * Applies `c` to `current` (the agent as read with the editor's fields query).
 * `patch` holds only the mutation variables whose value differs from now; json
 * columns (tools, skills, memory_config) are plain values here and serialized
 * by the caller. Throws AgentChangeError for a change that cannot be applied.
 */
export const applyAgentChanges = (
  current: Record<string, any>,
  c: AgentChanges,
  refs: AgentChangeRefs = {},
): { patch: Record<string, any>; changed: string[] } => {
  const patch: Record<string, any> = {};
  const changed = new Set<string>();

  for (const key of SCALAR_KEYS) {
    const value = c[key];
    if (value !== undefined && value !== current[key]) {
      patch[key] = value;
      changed.add(key);
    }
  }

  const originalTools = asList<AgentToolEntry>(current.tools, "tools");
  let tools = originalTools;
  if (c.tools) {
    const disable = new Set(c.tools.disable ?? []);
    tools = tools.filter((t) => !disable.has(t.id));
    for (const id of c.tools.enable ?? []) {
      if (disable.has(id) || tools.some((t) => t.id === id)) continue;
      const entry = refs.tools?.[id];
      if (!entry) throw new AgentChangeError(`Unknown tool id: ${id}.`);
      tools = [...tools, structuredClone(entry)];
    }
    const enabledSearch = c.tools.enable?.includes(WEB_SEARCH_TOOL_ID) && !disable.has(WEB_SEARCH_TOOL_ID);
    if (enabledSearch && !originalTools.some((t) => t.id === WEB_SEARCH_TOOL_ID) && !c.tools.web_search) {
      throw new AgentChangeError(
        "Web search needs a key. Ask for it with sidekick_request_secret, or name an existing variable in tools.web_search.",
      );
    }
    if (c.tools.web_search) tools = applyWebSearch(tools, c.tools.web_search, refs);
    if (!same(tools, originalTools)) changed.add("tools");
  }
  if (c.knowledge) {
    const before = tools;
    tools = applyKnowledge(tools, c.knowledge, refs);
    if (!same(tools, before)) changed.add("knowledge");
  }
  if (c.knowledge_editor) {
    const before = tools;
    tools = applyKnowledgeEditor(tools, c.knowledge_editor, refs);
    if (!same(tools, before)) changed.add("knowledge_editor");
  }
  if (c.connectors) {
    const original = tools;
    const known = (ref: string) => refs.connectors?.[ref];
    const detached = new Set<string>();
    for (const ref of c.connectors.detach ?? []) detached.add(known(ref)?.id ?? ref);
    let rows = original.filter((t) => !(t.type === "connector" && detached.has(t.id)));
    for (const item of c.connectors.attach ?? []) {
      const connector = known(item.id);
      if (!connector) throw new AgentChangeError(`Unknown connector: ${item.id}.`);
      if (detached.has(connector.id)) continue;
      if (connector.waitsFor.length > 0) {
        throw new AgentChangeError(
          `The connector "${connector.name}" is not ready yet (it still waits for: ${connector.waitsFor.join(", ")}), so it cannot be switched on for an agent. Nothing was changed.`,
        );
      }
      if (Array.isArray(item.tools) && item.tools.length === 0) {
        throw new AgentChangeError(
          `No tools of "${connector.name}" were named. Name at least one reviewed tool, or leave the list out for every reviewed tool. Nothing was changed.`,
        );
      }
      const chosen = [...new Set(item.tools ?? [])];
      const unknownTools = chosen.filter((t) => !connector.tools.includes(t));
      if (unknownTools.length) {
        throw new AgentChangeError(
          `"${connector.name}" has no reviewed tool named ${unknownTools.join(", ")}. Reviewed tools: ${connector.tools.join(", ") || "none"}. Nothing was changed.`,
        );
      }
      const entry: AgentToolEntry = {
        id: connector.id,
        type: "connector",
        name: connector.name,
        config: chosen.length ? [{ name: "tools", variable: "", type: "string", value: chosen.join(",") }] : [],
      };
      const at = rows.findIndex((t) => t.type === "connector" && t.id === connector.id);
      if (at >= 0) rows = rows.map((t, i) => (i === at ? entry : t));
      else rows = [...rows, entry];
    }
    if (!same(rows, original)) {
      tools = rows;
      changed.add("connectors");
    }
  }

  if (!same(tools, originalTools)) patch.tools = tools;

  if (c.skills) {
    const original = asList<{ id: string; name: string }>(current.skills, "skills");
    const detach = new Set(c.skills.detach ?? []);
    let skills = original.filter((s) => !detach.has(s.id));
    for (const id of c.skills.attach ?? []) {
      if (detach.has(id) || skills.some((s) => s.id === id)) continue;
      const name = refs.skillNames?.[id];
      if (name === undefined) throw new AgentChangeError(`Unknown skill id: ${id}.`);
      skills = [...skills, { id, name }];
    }
    if (!same(skills, original)) {
      patch.skills = skills;
      changed.add("skills");
    }
  }

  if (c.memory) {
    const memory = c.memory.context;
    if (memory !== (current.memory || null)) patch.memory = memory;
    if (memory === null) {
      if (current.memory_config != null) patch.memory_config = null;
    } else if (c.memory.config) {
      const existing = asObject(current.memory_config, "memory settings");
      const merged = { ...existing, ...c.memory.config };
      if (!same(merged, existing)) patch.memory_config = merged;
    }
    if ("memory" in patch || "memory_config" in patch) changed.add("memory");
  }

  if (c.access) {
    if (c.access.rights_mode !== current.rights_mode) patch.rights_mode = c.access.rights_mode;
    const users = normalizeGrants(current.RBAC?.users);
    const roles = normalizeGrants(current.RBAC?.roles);
    const nextUsers = c.access.users ? normalizeGrants(c.access.users) : users;
    const nextRoles = c.access.roles ? normalizeGrants(c.access.roles) : roles;
    if (!same(sortedGrants(nextUsers), sortedGrants(users)) || !same(sortedGrants(nextRoles), sortedGrants(roles))) {
      // The RBAC update replaces every grant kind it is given and deletes the
      // ones left out, so the team grants (which the Sidekick does not
      // change) go back exactly as they are.
      patch.RBAC = { users: nextUsers, roles: nextRoles, teams: normalizeGrants(current.RBAC?.teams) };
    }
    if ("rights_mode" in patch || "RBAC" in patch) changed.add("access");
  }

  if (c.guest_access) {
    // "email" is the backend's sign-in mode, stored as "regular".
    const requested = c.guest_access.mode ? (c.guest_access.mode === "email" ? "regular" : "public") : undefined;
    const storedMode = current.guest_auth_mode || "regular";
    if (c.guest_access.enabled && (requested ?? storedMode) === "password") {
      // Password-gated guest access is out of scope: the Sidekick cannot set a
      // password, and must not switch on the stored password mode either.
      throw new AgentChangeError(
        'This agent\'s guest access is password-protected, which the Sidekick cannot turn on. Pass guest_access.mode "public" or "email".',
      );
    }
    if (c.guest_access.enabled !== !!current.guest_access) patch.guest_access = c.guest_access.enabled;
    if (requested && requested !== storedMode) patch.guest_auth_mode = requested;
    if ("guest_access" in patch || "guest_auth_mode" in patch) changed.add("guest_access");
  }

  return { patch, changed: AGENT_CHANGE_KEYS.filter((key) => changed.has(key)) };
};
