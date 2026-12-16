import type { Knex } from "knex";
import type { User } from "@EXULU_TYPES/models/user";
import { hasKnowledgeWriteAccess } from "@SRC/graphql/utilities/access-control";

/** Existing flat folders remain at the root. Removing a folder never deletes its contents. */
export async function ensureFolderTree(db: Knex) {
  await db.raw(`
    ALTER TABLE context_folders ADD COLUMN IF NOT EXISTS parent_id uuid;
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'context_folders'::regclass
        AND conname = 'context_folders_parent_fk'
      ) THEN
        ALTER TABLE context_folders ADD CONSTRAINT context_folders_parent_fk
        FOREIGN KEY (parent_id) REFERENCES context_folders(id) ON DELETE SET NULL;
      END IF;
    END $$;
    CREATE INDEX IF NOT EXISTS context_folders_parent_idx ON context_folders(parent_id);

    CREATE OR REPLACE FUNCTION check_context_folder_parent() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      -- Serialize reparenting, including writes through the generic CRUD API.
      PERFORM pg_advisory_xact_lock('context_folders'::regclass::oid::bigint);
      IF EXISTS (
        WITH RECURSIVE ancestors(id) AS (
          SELECT NEW.parent_id
          UNION
          SELECT f.parent_id FROM context_folders f JOIN ancestors a ON f.id = a.id
        ) SELECT 1 FROM ancestors WHERE id = NEW.id
      ) THEN
        RAISE EXCEPTION 'A folder cannot contain itself' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS context_folders_parent_check ON context_folders;
    CREATE TRIGGER context_folders_parent_check
      AFTER INSERT OR UPDATE OF parent_id ON context_folders
      FOR EACH ROW WHEN (NEW.parent_id IS NOT NULL)
      EXECUTE FUNCTION check_context_folder_parent();
  `);
}

/** Move from the current database state, never from a browser's cached membership lists. */
export async function fileKnowledgeBase(
  trx: Knex.Transaction,
  user: User,
  contextId: string,
  folderId: string | null,
) {
  if (!user?.super_admin || !hasKnowledgeWriteAccess(user))
    throw new Error("Only super admins can organize knowledge folders.");
  const rows = await trx("context_folders").select("id", "context_ids").orderBy("id").forUpdate();
  if (folderId !== null && !rows.some((row) => row.id === folderId))
    throw new Error("Folder no longer exists.");
  for (const row of rows) {
    const ids = typeof row.context_ids === "string" ? JSON.parse(row.context_ids) : row.context_ids;
    if (!Array.isArray(ids)) throw new Error("Invalid folder membership.");
    const add = row.id === folderId;
    if (ids.includes(contextId) === add) continue;
    const next = add ? [...ids, contextId] : ids.filter((id) => id !== contextId);
    await trx("context_folders")
      .where({ id: row.id })
      .update({
        context_ids: JSON.stringify(next),
        updatedAt: trx.fn.now(),
      });
  }
  return true;
}
