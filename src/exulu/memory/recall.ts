import type { ExuluAgent } from "@EXULU_TYPES/models/agent";
import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluContext } from "@SRC/exulu/context";
import type { VectorSearchChunkResult } from "@SRC/graphql/resolvers/vector-search";
import { resolveMemoryConfig } from "./config";
import { buildMemoryPromptBlock, createRecallCollector, type RecallCollector, type RecalledMemory } from "./recall-collector";
import { buildRecallQuery, MAX_QUERY_CHARS } from "./recall-query";

export type RecallResult = {
  collector: RecallCollector | undefined;
  /**
   * The recalled chunks, handed to the knowledge search so it can weigh them
   * against its own results. While recall is on this is ONE array for the whole
   * turn: `followUp` appends to it, so a search later in the turn sees what was
   * recalled in between.
   */
  memoryItems: VectorSearchChunkResult[] | undefined;
  promptBlock: string;
  /**
   * Searches the memory again during the turn (recall-step.ts) and returns the
   * memories that were not recalled before. Same context, user and limit as the
   * first search. Absent when recall is off.
   */
  followUp?: (query: string) => Promise<RecalledMemory[]>;
};

/** New memories one follow-up search may add (the best-ranked ones). */
export const FOLLOW_UP_MAX_NEW = 5;

const EMPTY: RecallResult = { collector: undefined, memoryItems: undefined, promptBlock: "" };

/**
 * Memory pre-fetch shared by generateSync and generateStream (spec §3.1):
 * user-scoped hybrid search over the agent's memory context, limited by
 * memory_config, feeding the recall collector and the model-visible block.
 */
export async function recallMemories({ agent, contexts, query, user, db, previousUserTurns }: {
  agent: ExuluAgent | undefined;
  contexts: ExuluContext[] | undefined;
  query: string | undefined;
  user: User | undefined;
  db: any;
  previousUserTurns?: string[];
}): Promise<RecallResult> {
  if (!agent?.memory || !query) return { ...EMPTY };
  const context = contexts?.find((c) => c.id === agent.memory);
  if (!context) {
    console.warn(`[EXULU] memory: context "${agent.memory}" configured on agent "${agent.id}" was not found; memory off for this turn.`);
    return { ...EMPTY };
  }
  const config = resolveMemoryConfig(agent.memory_config);
  const collector = createRecallCollector(context, user, db);
  if (!config.retrieval.enabled) return { collector, memoryItems: undefined, promptBlock: "" };

  const search = (text: string) => context.search({
    query: text,
    itemFilters: [],
    chunkFilters: [],
    method: "hybridSearch",
    sort: { field: "updatedAt", direction: "desc" },
    trigger: "agent",
    limit: config.retrieval.limit,
    page: 1,
    user,
    role: user?.role?.id,
  });

  const memoryItems: VectorSearchChunkResult[] = [];
  const followUp = async (text: string): Promise<RecalledMemory[]> => {
    const q = (text ?? "").trim().slice(0, MAX_QUERY_CHARS);
    if (!q) return [];
    try {
      const known = new Set(collector.list().map((m) => m.id));
      // Best-ranked first; a follow-up adds at most FOLLOW_UP_MAX_NEW memories, so a
      // long tool loop cannot pull the whole memory base into the prompt.
      const freshIds = new Set<string>();
      const fresh = ((await search(q))?.chunks ?? []).filter((c) => {
        if (!c.item_id || known.has(c.item_id)) return false;
        if (!freshIds.has(c.item_id) && freshIds.size >= FOLLOW_UP_MAX_NEW) return false;
        freshIds.add(c.item_id);
        return true;
      });
      if (fresh.length === 0) return [];
      await collector.addFromChunks(fresh, "follow_up");
      // Only chunks whose memory the collector accepted (its loader applies the
      // caller's access rules) are passed on.
      const added = collector.list().filter((m) => !known.has(m.id));
      const addedIds = new Set(added.map((m) => m.id));
      memoryItems.push(...fresh.filter((c) => addedIds.has(c.item_id as string)));
      return added;
    } catch (e) {
      console.warn(`[EXULU] memory: follow-up recall failed for context "${context.id}"`, e instanceof Error ? e.message : e);
      return [];
    }
  };

  let result: Awaited<ReturnType<ExuluContext["search"]>> | undefined;
  try {
    result = await search(buildRecallQuery(query, previousUserTurns ?? []));
  } catch (e) {
    console.warn(`[EXULU] memory: recall failed for context "${context.id}"`, e instanceof Error ? e.message : e);
    return { collector, memoryItems, promptBlock: "", followUp };
  }
  const chunks = result?.chunks ?? [];
  if (chunks.length === 0) return { collector, memoryItems, promptBlock: "", followUp };
  await collector.addFromChunks(chunks, "prefetch");
  memoryItems.push(...chunks);
  return { collector, memoryItems, promptBlock: buildMemoryPromptBlock(collector.list()), followUp };
}
