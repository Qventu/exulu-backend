/**
 * How recalled memories are written into the model's prompt. Pure: imports types only, so the
 * replay eval (scripts/replay-eval) can render the same text without loading the backend's
 * database modules. recall-collector.ts re-exports everything here.
 */
import type { ExuluRightsMode } from "@EXULU_TYPES/rbac-rights-modes";

export type RecallSource = "prefetch" | "knowledge_search" | "follow_up";

export type RecalledMemory = {
  id: string; contextId: string; title: string; information: string; type?: string;
  rights_mode: ExuluRightsMode; createdBy: { id: number; name: string } | null;
  createdAt: string; updatedAt: string; source: RecallSource;
};

const cite = (s: string) => s.replace(/[{}",]/g, " ").replace(/\s+/g, " ").trim();

/** One memory as the model reads it: citation object, content, who saved it and when. */
export function memoryPromptLine(m: RecalledMemory): string {
  const who = m.createdBy ? `saved by ${m.createdBy.name}` : "saved earlier";
  const when = m.createdAt ? ` on ${m.createdAt.slice(0, 10)}` : "";
  return `- {item_name: "${cite(m.title)}", item_id: "${m.id}", context: "${m.contextId}"} ${m.information} (${who}${when}, ${m.rights_mode})`;
}

/** Model-visible block (spec §3.1). Citation objects match the frontend regex. */
export function buildMemoryPromptBlock(memories: RecalledMemory[]): string {
  if (memories.length === 0) return "";
  const lines = memories.map(memoryPromptLine);
  return [
    "Memories: facts people saved earlier for this assistant. Use them where relevant and cite each memory you rely on",
    "with its citation object exactly as given, e.g. {item_name: <title>, item_id: <id>, context: <contextId>}",
    ...lines,
  ].join("\n");
}
