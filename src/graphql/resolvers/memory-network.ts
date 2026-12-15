import type { Knex } from "knex";
import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluContext } from "@SRC/exulu/context";
import { getChunksTableName, getTableName } from "@SRC/exulu/table-names";
import { convertContextToTableDefinition } from "../utilities/convert-context-to-table-definition";
import { applyAccessControl, hasAgentsReadAccess } from "../utilities/access-control";
import { canReadContext } from "../knowledge-access";
import { checkMemoryBase } from "@SRC/exulu/memory/memory-base";

// Bound the pairwise comparison even on a large workspace. Keep embeddings
// in Postgres. A missing embedding should never hide the item.
const LIMIT = 128;
export async function memoryNetwork(db: Knex, context: ExuluContext | undefined, user?: User) {
  if (
    !context ||
    !user ||
    user.scope_mode === "agents" ||
    user.via_companion ||
    !hasAgentsReadAccess(user) ||
    !canReadContext(context, user) ||
    !checkMemoryBase(context).ok ||
    context.fields.some((f) => f.name === "type" && f.hidden)
  )
    return [];

  const table = getTableName(context.id);
  if (!(await db.schema.hasTable(table))) return [];
  const visible = applyAccessControl(
    convertContextToTableDefinition(context),
    db(table)
      .whereRaw("archived IS NOT TRUE")
      .select("id", "name", "type", "createdAt")
      .orderBy("createdAt", "desc", "last")
      .orderBy("id", "desc")
      .limit(LIMIT),
    user,
  );
  const chunks = getChunksTableName(context.id);
  if (!context.embedder || !(await db.schema.hasColumn(chunks, "embedding"))) {
    return (await visible).map((row) => ({ ...row, links: [] }));
  }

  // Older tables can serve similarity even before the coordinate migration.
  const position = (await db.schema.hasColumn(chunks, "px"))
    ? db.raw("avg(c.px) AS x, avg(c.py) AS y, avg(c.pz) AS z")
    : db.raw("NULL::real AS x, NULL::real AS y, NULL::real AS z");

  // Materialize the same authorized window for both endpoints. Order the
  // neighbours by cosine distance in the original embedding space. Link
  // backwards in time so replay never depends on future memories.
  const result = await db.raw(
    `
    WITH visible AS MATERIALIZED (?),
    vectors AS MATERIALIZED (
      SELECT v.id, v."createdAt", avg(c.embedding) AS embedding, ?
      FROM visible v JOIN ?? c ON c.source = v.id
      WHERE c.embedding IS NOT NULL GROUP BY v.id, v."createdAt"
    )
    SELECT m.*, a.x, a.y, a.z, ARRAY(
      SELECT b.id FROM vectors b
      WHERE (b."createdAt", b.id) < (m."createdAt", m.id)
        AND (a.embedding <=> b.embedding) <= 0.55
      ORDER BY a.embedding <=> b.embedding, b.id LIMIT 2
    ) AS links
    FROM visible m LEFT JOIN vectors a ON a.id = m.id
    ORDER BY m."createdAt" DESC NULLS LAST, m.id DESC
  `,
    [visible, position, chunks],
  );
  return result.rows;
}
