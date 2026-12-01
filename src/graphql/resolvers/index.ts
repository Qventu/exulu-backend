import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import { exuluProviderFields } from "../utilities/provider-fields";
import { getChunksTableName } from "@SRC/exulu/context";
import type { ExuluContext } from "@SRC/exulu/context";
import { getEntitiesForItem, resolveEntityModel } from "@SRC/exulu/entities";
import type { ExuluTool } from "@SRC/exulu/tool";
import { vectorSearch } from "./vector-search";
import { chunkSourceDocument, chunkWithItemQuery } from "./chunk-source-document";
import { getPresignedUrl } from "@SRC/uppy";
import type { ExuluConfig } from "@SRC/exulu/app";
import { finalizeRequestedFields } from "../utilities/sanitize-and-hydrate-fields";
import { BUDGET_ENTITY_SINGULARS } from "../utilities/budget-field";
import { applyAccessControl } from "../utilities/access-control";
import { getRequestedFields } from "./utils";
import { Knex as KnexType } from "knex";
import type { User } from "@EXULU_TYPES/models/user";
import { applySorting } from "./apply-sorting";
import { assertAllowedField } from "./field-allow-list";
import { applyFiltersGrouped } from "./apply-filters";
import { exuluApp } from "@SRC/exulu/app/singleton";
import type { ExuluAgent } from "@EXULU_TYPES/models/agent";
import { checkRecordAccess } from "@SRC/utils/check-record-access";
import { postgresClient } from "@SRC/postgres/client";
import { contextEmbedderInfoFor } from "@SRC/exulu/hydrate-embedders";
import { getEmbeddingModelInfo } from "@SRC/exulu/litellm/parse-embedding-models";

export const itemsPaginationRequest = async ({
  db,
  limit,
  page,
  filters,
  sort,
  table,
  user,
  fields,
}: {
  db: KnexType;
  limit: number;
  page: number;
  filters: any[];
  sort: { field: string; direction: "ASC" | "DESC" };
  table: ExuluTableDefinition;
  user: User;
  fields?: string[] | "*";
}): Promise<{
  items: any[];
  pageInfo: {
    pageCount: number;
    itemCount: number;
    currentPage: number;
    hasPreviousPage: boolean;
    hasNextPage: boolean;
  };
}> => {
  if (limit > 10000) {
    throw new Error("Limit cannot be greater than 10.000.");
  }

  // Create count query
  const tableName = table.name.plural.toLowerCase();
  let countQuery = db(tableName);
  countQuery = applyFiltersGrouped(countQuery, filters, table);
  countQuery = applyAccessControl(table, countQuery, user);

  // Get total count
  // eslint-disable-next-line @typescript-eslint/await-thenable
  const countResult = await countQuery.count("* as count");
  const itemCount = Number(countResult[0]?.count || 0);
  const pageCount = Math.ceil(itemCount / limit);
  const currentPage = page;
  const hasPreviousPage = currentPage > 1;
  const hasNextPage = currentPage <= pageCount - 1;

  // Create separate data query
  let dataQuery = db(tableName);
  dataQuery = applyFiltersGrouped(dataQuery, filters, table);
  dataQuery = applyAccessControl(table, dataQuery, user);

  dataQuery = applySorting(dataQuery, sort, undefined, table);
  if (page > 1) {
    dataQuery = dataQuery.offset((page - 1) * limit);
  }

  dataQuery = dataQuery.select(fields ? fields : "*").limit(limit);

  // eslint-disable-next-line @typescript-eslint/await-thenable
  let items = await dataQuery;

  return {
    items,
    pageInfo: {
      pageCount,
      itemCount,
      currentPage,
      hasPreviousPage,
      hasNextPage,
    },
  };
};

const removeProviderFields = (requestedFields: string[]) => {
  const filtered = requestedFields.filter((field) => !exuluProviderFields.includes(field));
  filtered.push("model");
  return filtered;
};

export const sanitizeRequestedFields = (
  table: ExuluTableDefinition,
  requestedFields: string[],
): string[] => {
  // Strip any hidden secret fields before building the SQL SELECT list.
  // They are write-only: they must never be returned by any read query.
  // This runs before the agent swap below so that guest_password_hash is
  // removed first — the swap then intentionally re-adds it for the
  // guest_has_password computed field.
  const hiddenNames = new Set(
    table.fields.filter((f) => f.hidden === true).map((f) => f.name),
  );
  if (hiddenNames.size > 0) {
    requestedFields = requestedFields.filter((f) => !hiddenNames.has(f));
  }

  if (table.name.singular === "agent") {
    requestedFields = removeProviderFields(requestedFields);
    // guest_has_password is computed from the hash column: swap the computed
    // name for the real column in the SQL selection.
    if (requestedFields.includes("guest_has_password")) {
      requestedFields = requestedFields.filter(
        (field) => field !== "guest_has_password",
      );
      requestedFields.push("guest_password_hash");
    }
  }
  // `budget` is computed from LiteLLM in finalizeRequestedFields, not a DB
  // column — keep it out of the SQL selection.
  if (BUDGET_ENTITY_SINGULARS.has(table.name.singular)) {
    requestedFields = requestedFields.filter((field) => field !== "budget");
  }
  if (table.name.singular === "workflow_template") {
    // `variables` is computed from steps_json in finalizeRequestedFields, not
    // a DB column (dropped from the schema 2026-01; only pre-drop DBs still
    // carry the orphaned physical column). steps_json is force-added as its
    // hydration source — onto the copy made by the filter, so the caller's
    // requestedFields (which finalizeRequestedFields consults to strip an
    // unrequested steps_json from the payload) stays untouched.
    requestedFields = requestedFields.filter((field) => field !== "variables");
    if (!requestedFields.includes("steps_json")) {
      requestedFields.push("steps_json");
    }
  }
  if (!requestedFields.includes("id")) {
    // We always add the id for the postgres selection
    // to avoid issues with rbac, which needs this field.
    // We remove it again during the "finalizeRequestedFields"
    // step in case it wasnt requested for the final payload.
    requestedFields.push("id");
  }
  if (requestedFields.includes("chunks")) {
    // remove from array
    requestedFields = requestedFields.filter((field) => field !== "chunks");
  }
  return requestedFields;
};

export function createQueries(
  table: ExuluTableDefinition,
  tools: ExuluTool[],
  contexts: ExuluContext[],
  config?: ExuluConfig,
) {
  const tableNamePlural = table.name.plural.toLowerCase();
  const tableNameSingular = table.name.singular.toLowerCase();
  const queries = {
    [`${tableNameSingular}ById`]: async (_, args, context, info) => {

      let result: ExuluAgent | undefined;
      const requestedFields = getRequestedFields(info);
      const sanitizedFields = sanitizeRequestedFields(table, requestedFields);

      if (table.name.singular === "agent") {
        // First check if the agent is defined as code
        // and provided to the ExuluApp constructor.
        result = await exuluApp.get().agent(args.id);
        if (result) {
          const hasAccess = await checkRecordAccess(result, "read", context.user);
          if (!hasAccess) {
            result = undefined;
          } else {
            // Remove fields that are not requested.
            const object = {};
            requestedFields.forEach((field) => {
              object[field] = result![field];
            });
            result = object as ExuluAgent;
          }
        }
      } else {
        const { db } = context;
        let query = db.from(tableNamePlural).select(sanitizedFields).where({ id: args.id });
        query = applyAccessControl(table, query, context.user);
        result = await query.first();
      }

      return finalizeRequestedFields({
        args,
        table,
        requestedFields,
        contexts,
        tools,
        result,
        user: context.user,
      });
    },
    [`${tableNameSingular}ByIds`]: async (_, args, context, info) => {

      const requestedFields = getRequestedFields(info);
      const sanitizedFields = sanitizeRequestedFields(table, requestedFields);

      let result: ExuluAgent[] = [];
      if (table.name.singular === "agent") {
        for (const id of args.ids) {
          // First check if the agent is defined as code
          // and provided to the ExuluApp constructor.
          //
          // Per id, and tolerating a throw. `app.agent()` THROWS
          // "Agent instance not found." for an id with no row
          // (exulu/app/index.ts) — while this loop's own `if (agent)` below
          // shows its author expected a falsy return instead. That
          // disagreement is the bug: without this catch, ONE unresolvable id
          // fails the whole query, so a caller asking for five agents gets an
          // error rather than the four that exist.
          //
          // And an unresolvable id is a steady state, not an edge case: every
          // caller of this query reads ids out of a json column with no
          // foreign key (shared_artifacts.agent_slots, eval runs, feedback
          // rows), and nothing prunes them when an agent is deleted. So a
          // deleted agent would take a whole artifact's call to action, or a
          // whole feedback list's labels, down with it.
          //
          // "Absent from the result" is what every caller already handles —
          // it is what the paginated query does for the same id, and what the
          // `if (agent)` and the access check below already produce. Logged
          // rather than silent, because this catch is wide enough to swallow
          // a genuine failure (a database that is down would read as "no
          // agents"), and that must be findable.
          let agent: ExuluAgent | undefined;
          try {
            agent = await exuluApp.get().agent(id);
          } catch (error) {
            console.warn(`${tableNameSingular}ByIds: ${id} not resolved`, error);
            continue;
          }
          if (agent) {
            const hasAccess = await checkRecordAccess(agent, "read", context.user);
            if (hasAccess) {
              // Remove fields that are not requested.
              const object = {};
              requestedFields.forEach((field) => {
                object[field] = agent![field];
              });
              result.push(object as ExuluAgent);
            }
          }
        }
      } else {
        const { db } = context;
        let query = db.from(tableNamePlural).select(sanitizedFields).whereIn("id", args.ids);
        query = applyAccessControl(table, query, context.user);
        result = await query;
      }

      return finalizeRequestedFields({
        args,
        table,
        requestedFields,
        contexts,
        tools,
        result,
        user: context.user,
      });
    },
    [`${tableNameSingular}One`]: async (_, args, context, info) => {
      const { filters = [], sort } = args;
      const { db } = context;
      const requestedFields = getRequestedFields(info);
      const sanitizedFields = sanitizeRequestedFields(table, requestedFields);
      let query = db.from(tableNamePlural).select(sanitizedFields);
      query = applyFiltersGrouped(query, filters, table);
      query = applyAccessControl(table, query, context.user);
      query = applySorting(query, sort, undefined, table);
      let result = await query.first();
      // todo add coding based agents
      return finalizeRequestedFields({
        args,
        table,
        requestedFields,
        contexts,
        tools,
        result,
        user: context.user,
      });
    },
    [`${tableNamePlural}Pagination`]: async (_, args, context, info) => {
      const { db } = context;
      const { limit = 10, page = 0, filters = [], sort } = args;
      const requestedFields = getRequestedFields(info);
      const sanitizedFields = sanitizeRequestedFields(table, requestedFields);
      const { items, pageInfo } = await itemsPaginationRequest({
        db,
        limit,
        page,
        filters,
        sort,
        table,
        user: context.user,
        fields: sanitizedFields,
      });
      // todo add coding based agents
      return {
        pageInfo,
        items: finalizeRequestedFields({
          args,
          table,
          requestedFields,
          contexts,
          tools,
          result: items,
          user: context.user,
        }),
      };
    },
    // Add generic statistics query for all tables
    [`${tableNamePlural}Statistics`]: async (_, args, context) => {
      const { filters = [], groupBy, limit = 10 } = args;
      const { db } = context;

      let query = db(tableNamePlural);
      query = applyFiltersGrouped(query, filters, table);
      query = applyAccessControl(table, query, context.user);

      query = query.limit(limit);

      // Group by the specified field and count
      if (groupBy) {
        assertAllowedField(table, groupBy, "group");
        query = query.select(groupBy).groupBy(groupBy);

        // if table is tracking, then instead of counting we sum the total column
        if (tableNamePlural === "tracking") {
          query = query.sum("total as count");
        } else {
          query = query.count("* as count");
        }
        const results = await query;
        return results.map((r) => ({
          group: r[groupBy],
          count: r.count ? Number(r.count) : 0,
        }));
      } else {
        // Just return total count
        // if table is tracking, then instead of counting we sum the total column
        if (tableNamePlural === "tracking") {
          query = query.sum("total as count");
          const [{ count }] = await query.sum("total as count");
          return [
            {
              group: "total",
              count: count ? Number(count) : 0,
            },
          ];
        } else {
          const [{ count }] = await query.count("* as count");
          return [
            {
              group: "total",
              count: count ? Number(count) : 0,
            },
          ];
        }
      }
    },
  };
  if (table.type === "items") {
    queries[`${tableNamePlural}VectorSearch`] = async (_, args, context) => {
      const exists = contexts.find((context) => context.id === table.id);
      if (!exists) {
        throw new Error("Context " + table.id + " not found in registry.");
      }
      const { limit = 10, page = 0, itemFilters = [], chunkFilters = [], sort } = args;
      return await vectorSearch({
        limit: limit || exists.configuration.maxRetrievalResults || 10,
        page,
        itemFilters,
        chunkFilters,
        sort,
        context: exists,
        db: context.db,
        query: args.query,
        method: args.method,
        user: context.user,
        role: context.user?.role?.id,
        trigger: "api",
        cutoffs: args.cutoffs,
        expand: args.expand,
        entityFilter: args.entityFilter,
      });
    };
    queries[`${tableNameSingular}StaleEntityCount`] = async (_, _args, _context) => {
      const exists = contexts.find((ctx) => ctx.id === table.id);
      if (!exists) {
        throw new Error("Context " + table.id + " not found in registry.");
      }
      return await exists.entityLayer.countStale();
    };
    queries[`${tableNameSingular}EntityModel`] = async (_, _args, _context) => {
      const exists = contexts.find((ctx) => ctx.id === table.id);
      if (!exists) {
        throw new Error("Context " + table.id + " not found in registry.");
      }
      return await resolveEntityModel(exists);
    };
    queries[`${tableNameSingular}EmbedderInfo`] = async (_, _args, _context) => {
      const exists = contexts.find((ctx) => ctx.id === table.id);
      if (!exists) {
        throw new Error("Context " + table.id + " not found in registry.");
      }
      const info = await contextEmbedderInfoFor(exists);

      // A stale model must not break the very query whose job is to report
      // that it is stale — that would leave the admin unable to see, let
      // alone fix, the misconfiguration.
      //
      // A null dimension alone does not say that, though: the UI would show a
      // configured model while hydration has already refused it and search
      // raises ContextEmbedderNotConfigured. `effectiveModelUnavailable`
      // names the state outright.
      let dimensionality: number | null = null;
      let effectiveModelUnavailable = false;
      if (info.effectiveModel) {
        try {
          dimensionality = getEmbeddingModelInfo(info.effectiveModel).dimensionality;
        } catch {
          dimensionality = null;
          effectiveModelUnavailable = true;
        }
      }

      let chunkCount = 0;
      try {
        const { db } = await postgresClient();
        const [row] = await db.from(getChunksTableName(exists.id)).count({ count: "*" });
        chunkCount = Number(row?.count ?? 0);
      } catch {
        // No chunks table yet — the common case for a context being
        // configured for the first time.
        chunkCount = 0;
      }

      return { ...info, dimensionality, chunkCount, effectiveModelUnavailable };
    };
    queries[`${tableNameSingular}EntitiesForItem`] = async (_, args, _context) => {
      const exists = contexts.find((ctx) => ctx.id === table.id);
      if (!exists) {
        throw new Error("Context " + table.id + " not found in registry.");
      }
      if (!args.item) {
        throw new Error("Item id is required.");
      }
      return await getEntitiesForItem(exists, args.item);
    };
    queries[`${tableNameSingular}ChunkById`] = async (_, args, context) => {
      const exists = contexts.find((ctx) => ctx.id === table.id);
      if (!exists) {
        throw new Error("Context " + table.id + " not found in registry.");
      }
      // Narrowed to the items the caller may read: a chunk id alone must not
      // be enough to read the text of an item shared with other roles only.
      const chunk = await chunkWithItemQuery(context.db, table, exists.id, context.user, args.id);

      if (!chunk) {
        return null;
      }

      return {
        chunk_content: chunk.chunk_content,
        chunk_index: chunk.chunk_index,
        chunk_id: chunk.chunk_id,
        chunk_source: chunk.chunk_source,
        chunk_metadata: chunk.chunk_metadata,
        chunk_created_at: chunk.chunk_created_at,
        chunk_updated_at: chunk.chunk_updated_at,
        item_id: chunk.item_id,
        item_name: chunk.item_name,
        item_external_id: chunk.item_external_id,
        item_updated_at: chunk.item_updated_at,
        item_created_at: chunk.item_created_at,
      };
    };
    queries[`${tableNameSingular}ChunkSourceDocument`] = async (_, args, context) => {
      const exists = contexts.find((ctx) => ctx.id === table.id);
      if (!exists) {
        throw new Error("Context " + table.id + " not found in registry.");
      }
      if (!config?.fileUploads) {
        return null;
      }
      return await chunkSourceDocument({
        db: context.db,
        table,
        context: exists,
        user: context.user,
        chunkId: args.id,
        s3prefix: config.fileUploads.s3prefix,
        sign: (bucket, key) => getPresignedUrl(bucket, key, config),
      });
    };
  }

  return queries;
}
