import type { Knex } from "knex";
import { exuluApp } from "./app/singleton";
import { getChunksTableName, getTableName } from "./table-names";

/** Commit the replacement as a unit so the map never sees the gap between delete and insert. */
export async function replaceItemChunks(
  db: Knex,
  contextId: string,
  source: string,
  rows: Record<string, unknown>[],
) {
  const chunks = getChunksTableName(contextId);
  const removed = await db.transaction(async (trx) => {
    const deleted = await trx(chunks).where({ source }).delete();
    if (rows.length) await trx(chunks).insert(rows);
    await trx(getTableName(contextId)).where({ id: source }).update({
      chunks_count: rows.length,
      embeddings_updated_at: new Date().toISOString(),
    });
    return deleted;
  });
  if (removed || rows.length) await exuluApp.chunksChanged(contextId);
}

/** Shared by SDK and GraphQL deletes. Publish once even for a bulk operation. */
export async function deleteChunks(
  db: Knex,
  contextId: string,
  target: { source: string } | { sources: string[] } | { all: true } | { limit: number },
) {
  const chunks = getChunksTableName(contextId);
  const query = db.from(chunks);
  if ("source" in target) query.where({ source: target.source });
  else if ("sources" in target) query.whereRaw("source = ANY(?::uuid[])", [target.sources]);
  else if ("limit" in target) {
    // PostgreSQL has no DELETE LIMIT. Select the affected ids first.
    query.whereIn("id", db(chunks).select("id").limit(target.limit));
  }
  const removed = await query.delete();
  if (removed) await exuluApp.chunksChanged(contextId);
  return removed;
}
