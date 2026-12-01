import type { Knex } from "knex";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import type { User } from "@EXULU_TYPES/models/user";
import { getChunksTableName, getTableName } from "@SRC/exulu/context";
import { isDerivedKey } from "@SRC/exulu/document-cache/keys";
import { isProjectKey } from "@SRC/exulu/project-files";
import { applyAccessControl } from "../utilities/access-control";

/**
 * One chunk joined to its item, narrowed to the items the caller may read.
 * Both chunk resolvers go through here: a chunk is part of its item, so a
 * caller who cannot read the item gets no row (and with it neither the chunk
 * text nor its source document).
 */
export function chunkWithItemQuery(
  db: Knex,
  table: ExuluTableDefinition,
  contextId: string,
  user: User | undefined,
  chunkId: string,
  itemColumns: string[] = [],
) {
  const query = db(getChunksTableName(contextId) + " as chunks")
    .select([
      "chunks.id as chunk_id",
      "chunks.source as chunk_source",
      "chunks.content as chunk_content",
      "chunks.chunk_index",
      "chunks.metadata as chunk_metadata",
      db.raw('chunks."createdAt" as chunk_created_at'),
      db.raw('chunks."updatedAt" as chunk_updated_at'),
      "items.id as item_id",
      "items.name as item_name",
      "items.external_id as item_external_id",
      db.raw('items."updatedAt" as item_updated_at'),
      db.raw('items."createdAt" as item_created_at'),
      ...itemColumns.map((column) => `items.${column} as item_file_${column}`),
    ])
    // Inner join: a chunk whose item is gone has nothing to check access against.
    .join(getTableName(contextId) + " as items", "chunks.source", "items.id")
    .where("chunks.id", chunkId);
  return applyAccessControl(table, query, user, "items").first();
}

/** Columns that hold the object keys of an item's `file` fields. */
export function fileKeyColumns(fields: { name: string; type?: string }[] | undefined): string[] {
  return (fields ?? [])
    .filter((field) => field.type === "file")
    .map((field) => (field.name.endsWith("_s3key") ? field.name : `${field.name}_s3key`));
}

/**
 * The stored key ("bucket/key") of the document a chunk was cut from, or
 * undefined. The chunk's metadata names it (`pdf`, else `document`), but only
 * a key the item itself stores in one of its file fields is accepted: chunk
 * metadata is written by a deployment's processor code, and this keeps the
 * lookup from ever signing an object the item does not own.
 */
export function pickSourceDocumentKey(
  metadata: unknown,
  itemFileKeys: unknown[],
): string | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const { pdf, document } = metadata as Record<string, unknown>;
  const stored = new Set(itemFileKeys.filter((k): k is string => typeof k === "string" && k !== ""));
  return [pdf, document].find((k): k is string => typeof k === "string" && stored.has(k));
}

export type ChunkSourceDocument = { url: string; filename: string; page: number | null };

/**
 * A short-lived URL for the source document of a chunk, for a caller who may
 * read the chunk's item. Where the object lies in the bucket does not matter:
 * the item's access rule decides, not the uploader's `user_<id>/` directory
 * (which the generic /s3/download route would refuse to everyone else).
 */
export async function chunkSourceDocument(deps: {
  db: Knex;
  table: ExuluTableDefinition;
  context: { id: string; fields?: { name: string; type?: string }[] };
  user: User | undefined;
  chunkId: string;
  s3prefix?: string | null;
  sign: (bucket: string, key: string) => Promise<string>;
}): Promise<ChunkSourceDocument | null> {
  const columns = fileKeyColumns(deps.context.fields);
  if (columns.length === 0) return null;
  const row = await chunkWithItemQuery(
    deps.db,
    deps.table,
    deps.context.id,
    deps.user,
    deps.chunkId,
    columns,
  );
  if (!row) return null;
  const stored = pickSourceDocumentKey(
    row.chunk_metadata,
    columns.map((column) => row[`item_file_${column}`]),
  );
  if (!stored) return null;
  const slash = stored.indexOf("/");
  if (slash <= 0) return null;
  const bucket = stored.slice(0, slash);
  const key = stored.slice(slash + 1);
  // Backend-internal and project stores are never an item's source document.
  if (!key || isDerivedKey(key, deps.s3prefix) || isProjectKey(key, deps.s3prefix)) return null;
  const page = Number.parseInt(String((row.chunk_metadata as any)?.page ?? ""), 10);
  return {
    url: await deps.sign(bucket, key),
    filename: key.slice(key.lastIndexOf("/") + 1),
    page: Number.isFinite(page) && page > 0 ? page : null,
  };
}
