import type { Knex } from "knex";
import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluContext } from "@SRC/exulu/context";
import { getTableName } from "@SRC/exulu/table-names";
import { applyAccessControl } from "../utilities/access-control";
import { convertContextToTableDefinition } from "../utilities/convert-context-to-table-definition";

export const healthFields = [
  "item_count",
  "chunk_total",
  "stuck_count",
  "stale_count",
  "last_updated_at",
  "indexing_count",
  "indexing_ids",
  "review_items",
];

/** Same row grants as item pagination. Never expose job payloads or unscoped totals. */
export async function knowledgeHealth(
  db: Knex,
  context: ExuluContext,
  user: User,
  selected: string[],
) {
  if (!selected.some((field) => healthFields.includes(field))) return {};
  const table = getTableName(context.id);
  try {
    const visible = () =>
      applyAccessControl(
        convertContextToTableDefinition(context),
        db({ items: table }).where("items.archived", false),
        user,
        "items",
      ) as Knex.QueryBuilder;

    // A processor can enqueue an embedder for the same item. Count the item once.
    const active = () =>
      db("job_results")
        .distinct("item")
        .where("context", context.id)
        .whereIn("type", ["processor", "embedder"])
        .whereIn("state", ["waiting", "active", "delayed"])
        .whereNotNull("item");
    const needsJobs =
      !!context.embedder &&
      selected.some((k) => ["indexing_count", "indexing_ids", "review_items"].includes(k));
    const query = visible();
    if (needsJobs) {
      query.leftJoin(active().as("jobs"), db.raw("jobs.item = items.id::text"));
      query.select(
        db.raw("count(jobs.item) filter (where coalesce(items.chunks_count,0) = 0) as pending"),
      );
    }
    const row = await query
      .select(
        db.raw(`
      count(*) as total,
      coalesce(sum(items.chunks_count), 0) as chunks,
      count(*) filter (where coalesce(items.chunks_count,0) = 0) as missing,
      count(*) filter (where items.embeddings_updated_at <= now() - interval '30 days') as stale,
      max(items."updatedAt") as latest`),
      )
      .first();

    // Only the open workspace needs item identities. Keep the library payload bounded.
    const missing = () => visible().whereRaw("coalesce(items.chunks_count,0) = 0");
    const pending = Number(row.pending ?? 0);
    const indexing_ids =
      pending && selected.includes("indexing_ids")
        ? await missing()
            .whereExists(active().whereRaw("job_results.item = items.id::text"))
            .pluck("items.id")
        : [];
    const review_items =
      needsJobs && Number(row.missing) > pending && selected.includes("review_items")
        ? await missing()
            .whereNotExists(active().whereRaw("job_results.item = items.id::text"))
            .select("items.id", "items.name")
            .orderBy("items.updatedAt", "desc")
            .limit(25)
        : [];

    return {
      item_count: Number(row.total),
      chunk_total: Number(row.chunks),
      stuck_count: Number(row.missing),
      stale_count: Number(row.stale),
      indexing_count: pending,
      indexing_ids,
      review_items,
      last_updated_at: row.latest ? new Date(row.latest).toISOString() : null,
    };
  } catch (error) {
    // Older installations can have a context registered before its tables exist.
    console.warn("[EXULU] Knowledge status unavailable for", context.id, (error as Error).message);
    return {};
  }
}
