import { createHash } from "node:crypto";
import type { Knex } from "knex";
import type { UIMessage } from "ai";
import type { User } from "@EXULU_TYPES/models/user";
import { isPendingApprovalToolPart } from "./auto-decline-stale-approvals";

export const ADOPTION_DAY = "imp_chat_day_v1";

export interface AdoptionSession {
  project?: string | null;
  run?: string | null;
  metadata?: { channel?: unknown } | null;
}

interface Turn {
  user: User;
  session: AdoptionSession;
  agent: string;
  guest: boolean;
  failed: boolean;
  request?: UIMessage;
  answer: UIMessage;
}

// Presence, not a request counter. One row per UTC day, person, project,
// agent and combination of capabilities. Repeated answers cost no extra
// rows and no content, filenames, session IDs or tool arguments are stored.
export function adoptionDay(turn: Turn, now = new Date()) {
  const { user, session, agent, request, answer } = turn;
  if (
    turn.guest || turn.failed || !user.id || user.via_companion ||
    user.type === "api" || (user.role?.name || String(user.type)) === "external" ||
    session.run || session.metadata?.channel || request?.role !== "user" ||
    !request.parts?.length || answer.role !== "assistant" ||
    answer.parts.some(isPendingApprovalToolPart) ||
    !answer.parts.some(p => p.type === "text" && p.text.trim())
  ) return null;

  const features = new Set(["chat"]);
  if (request.parts.some(p => p.type === "file")) features.add("file");
  for (const p of answer.parts) {
    if (!("state" in p) || p.state !== "output-available") continue;
    const tool = p.type === "dynamic-tool" ? p.toolName : p.type.slice(5);
    if (/^(context_search|knowledge_search|search_context)(_|$)/.test(tool)) features.add("knowledge");
    else if (/^(web_search|internet_search)$/.test(tool)) features.add("web");
    else features.add("tool");
  }

  const createdAt = now.toISOString().slice(0, 10);
  const label = JSON.stringify([agent, ...Array.from(features).sort()]);
  const project = session.project ?? null;
  const key = JSON.stringify([ADOPTION_DAY, createdAt, user.id, project, label]);
  // Postgres accepts a UUID in compact hex form.
  const id = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return { id, createdAt, name: ADOPTION_DAY, type: "AGENT_RUN", total: 1, user: user.id, project, label };
}

export async function recordAdoptionDay(db: Knex, turn: Turn) {
  try {
    const row = adoptionDay(turn);
    if (row) await db("tracking").insert(row).onConflict("id").ignore();
  } catch {
    // A failed observation must never interrupt the chat or leak a DB payload.
    console.error("[EXULU] Failed to record chat adoption day");
  }
}
