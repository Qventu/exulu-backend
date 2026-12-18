import type { FetchFunction } from "@ai-sdk/provider-utils";
import { relaxNonStrictResponseFormat } from "./strict-json-schema";

const MAX_LEN = 63;

function sanitizeTagValue(
  raw: string | number | undefined | null,
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).normalize("NFKC").toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  return s.slice(0, MAX_LEN);
}

/**
 * GAP — workflow / context / embedder attribution (see design/pages/analytics.md §4):
 * `routine_id_` / `routine_name_` are now SHIPPED (Phase 3.3.2): LLM calls
 * triggered through workflow_templates (one-shot runWorkflow + cron
 * upsertWorkflowSchedule) emit these alongside the user/role/project/agent/team
 * tags, so /analytics and /admin/budgets can attribute spend per routine.
 *
 * `context_id_` / `context_name_` are now SHIPPED too: embedding-side calls
 * (document ingestion + query embedding via resolveEmbedder) emit these so RAG
 * context spend is attributable per context.
 *
 * Still gap: `workflow_id_` (DAG/graph workflows distinct from routines). To
 * close it, add the optional fields here and thread them through every
 * LLM-invoking callsite. Do NOT silently route through agent_id_ to make a tab
 * "work"; that would conflate direct chat with the other call types and break
 * trust in analytics numbers.
 */
export function buildTags(input: {
  user_id?: number | string;
  role_id?: string;
  team_id?: string;
  project_id?: string;
  agent_id?: string;
  routine_id?: string;
  context_id?: string;
  user_name?: string;
  role_name?: string;
  project_name?: string;
  agent_name?: string;
  team_name?: string;
  routine_name?: string;
  context_name?: string;
}): string[] {
  const candidates: (string | number | undefined)[] = [];

  if (input.user_id) {
    candidates.push("user_id_" + input.user_id);
  }
  if (input.user_name) {
    candidates.push("user_name_" + input.user_name);
  }
  if (input.role_id) {
    candidates.push("role_id_" + input.role_id);
  }
  if (input.role_name) {
    candidates.push("role_name_" + input.role_name);
  }
  if (input.project_id) {
    candidates.push("project_id_" + input.project_id);
  }
  if (input.project_name) {
    candidates.push("project_name_" + input.project_name);
  }
  if (input.agent_id) {
    candidates.push("agent_id_" + input.agent_id);
  }
  if (input.agent_name) {
    candidates.push("agent_name_" + input.agent_name);
  }
  if (input.team_id) {
    candidates.push("team_id_" + input.team_id);
  }
  if (input.team_name) {
    candidates.push("team_name_" + input.team_name);
  }
  if (input.routine_id) {
    candidates.push("routine_id_" + input.routine_id);
  }
  if (input.routine_name) {
    candidates.push("routine_name_" + input.routine_name);
  }
  if (input.context_id) {
    candidates.push("context_id_" + input.context_id);
  }
  if (input.context_name) {
    candidates.push("context_name_" + input.context_name);
  }

  console.log("[EXULU] Candidates", candidates);
  
  const out: string[] = [];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    const value = sanitizeTagValue(candidate);
    console.log("[EXULU] Sanitized tag value", value);
    if (value === undefined || value === "") continue;
    out.push(value);
  }
  return out;
}

export type BudgetEntityType =
  | "user"
  | "role"
  | "team"
  | "project"
  | "agent"
  | "routine";

/**
 * Canonical LiteLLM tag a budget attaches to for a given entity. Budgets use
 * the stable `*_id_*` dimension only (ids survive renames; names do not). This
 * is the single source of truth for budget tag naming — the frontend sends
 * `{ entityType, entityId }` and the backend derives the tag here, so tag
 * sanitization is never duplicated.
 */
export function budgetTagFor(
  entityType: BudgetEntityType,
  id: string | number,
): string {
  const value = sanitizeTagValue(`${entityType}_id_${id}`);
  return value ?? "";
}

type FetchInit = Parameters<typeof globalThis.fetch>[1];

function decodeBody(body: unknown): string | undefined {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return undefined;
}

function stripContentLengthHeader(headers: unknown): unknown {
  if (!headers) return headers;
  if (typeof (headers as { delete?: unknown }).delete === "function") {
    // Headers instance
    const clone = new (globalThis as any).Headers(headers as any);
    clone.delete("content-length");
    return clone;
  }
  if (Array.isArray(headers)) {
    return (headers as Array<[string, string]>).filter(
      ([k]) => k.toLowerCase() !== "content-length",
    );
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers as Record<string, string>)) {
    if (k.toLowerCase() === "content-length") continue;
    out[k] = v;
  }
  return out;
}

export function createTaggedFetch(tags: string[]): FetchFunction {
  const labeled = async (input: Parameters<typeof globalThis.fetch>[0], init?: FetchInit) => {
    try {
      if (!init || !init.body) return globalThis.fetch(input, init);

      const method = (init.method ?? "POST").toUpperCase();
      if (method !== "POST" && method !== "PUT" && method !== "PATCH") {
        return globalThis.fetch(input, init);
      }

      const decoded = decodeBody(init.body);
      if (decoded === undefined) {
        console.warn("[vertex-labels] unsupported body type, forwarding unchanged");
        return globalThis.fetch(input, init);
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(decoded);
      } catch {
        console.warn("[vertex-labels] body is not JSON, forwarding unchanged");
        return globalThis.fetch(input, init);
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return globalThis.fetch(input, init);
      }

      // Every chat request to LiteLLM passes here, so this is also where a
      // structured-output schema that OpenAI's strict mode would refuse (400
      // on Azure for any optional field) is sent non-strict instead.
      relaxNonStrictResponseFormat(parsed);

      const existing = (parsed.metadata as Record<string, string> | undefined) ?? {};
      parsed.metadata = { ...existing, tags: tags };

      console.log("[EXULU] tags", parsed.metadata);

      const nextInit = {
        ...init,
        body: JSON.stringify(parsed),
        headers: stripContentLengthHeader(init.headers) as FetchInit extends infer T
          ? T extends { headers?: infer H }
          ? H
          : never
          : never,
      } as FetchInit;
      return globalThis.fetch(input, nextInit);
    } catch (err) {
      console.warn("[vertex-labels] label injection failed, forwarding unchanged", err);
      return globalThis.fetch(input, init);
    }
  };
  return labeled as unknown as FetchFunction;
}
