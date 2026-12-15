import type { Knex } from "knex";
import type { ExuluContext, ExuluContextFieldDefinition } from "@SRC/exulu/context";
import { getTableName, getChunksTableName } from "@SRC/exulu/table-names";
import { contextFieldsForSync } from "@SRC/exulu/context-fields-for-sync";
import { mapType } from "@SRC/utils/map-types";
import { sanitizeName } from "@SRC/utils/sanitize-name";
import { decimalColumnWarning } from "./decimal-column-warning";

export const addMissingFields = async (
  knex: Knex,
  tableName: string,
  fields: any[],
  skipFields: string[] = [],
) => {
  for (const field of fields) {
    const { type, name, default: defaultValue, unique } = field;
    if (!type || !name) {
      continue;
    }

    const sanitizedName = sanitizeName(name);

    if (skipFields.includes(name)) {
      continue;
    }

    const hasColumn = await knex.schema.hasColumn(tableName, sanitizedName);
    if (!hasColumn) {
      console.log(`[EXULU] Adding missing field '${sanitizedName}' to ${tableName} table.`);
      await knex.schema.alterTable(tableName, (table) => {
        mapType(table, type, sanitizedName, defaultValue, unique);
      });
    } else {
      console.log(`[EXULU] Field '${sanitizedName}' already exists in ${tableName} table.`);
      if (type === "decimal") {
        const dataType = await knex.raw(
          `SELECT data_type FROM information_schema.columns WHERE table_name = ? AND column_name = ?`,
          [tableName, sanitizedName],
        );
        const warning = decimalColumnWarning(
          type,
          dataType.rows?.[0]?.data_type,
          tableName,
          sanitizedName,
        );
        if (warning) console.warn(warning);
      }
    }
  }
};

/** Used by init-db and by live, transactional definition changes. */
export async function syncContextTables(
  db: Knex,
  context: ExuluContext,
  managed: boolean,
  additions?: ExuluContextFieldDefinition[],
) {
  const items = getTableName(context.id);
  if (additions) {
    // Only the new columns need an ALTER lock. Never adopt a column that
    // exists outside the registry or touch the chunks table on an edit.
    await db.schema.alterTable(items, (table) => {
      for (const field of contextFieldsForSync({ fields: additions })) {
        mapType(table, field.type as ExuluContextFieldDefinition["type"], field.name);
      }
    });
  } else if (await db.schema.hasTable(items)) {
    await addMissingFields(db, items, contextFieldsForSync(context));
  } else {
    await context.createItemsTable(db);
  }

  // Existing projects may use index as metadata on long text or JSON.
  // Only UI definitions opt in to these bounded scalar B-tree indexes.
  if (managed) {
    for (const field of additions ?? context.fields) {
      if (!field.index) continue;
      await db.raw("CREATE INDEX IF NOT EXISTS ?? ON ?? (??)", [
        `${items}_f_${field.name}_idx`,
        items,
        field.name,
      ]);
    }
  }

  if (additions) return;
  const chunks = getChunksTableName(context.id);
  if (await db.schema.hasTable(chunks)) {
    for (const column of ["px", "py", "pz"]) {
      await db.raw("ALTER TABLE ?? ADD COLUMN IF NOT EXISTS ?? real", [chunks, column]);
    }
  } else if (context.embedder) {
    await context.createChunksTable(db);
  }
}
