import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluContext } from "@SRC/exulu/context";
import { ExuluTool } from "@SRC/exulu/tool";
import { isEmbedderNotConfigured } from "@SRC/exulu/embedder-not-configured";
import { withTruncatedItemFields } from "@SRC/exulu/search-fields";
import { z } from "zod";

/**
 * This tool's display name — exported so the sanitized key it maps to (used
 * by claim-check's finish-metadata to detect when session-attached-item
 * search, not agentic retrieval, grounded an answer) breaks loudly on a
 * rename instead of silently losing that detection.
 */
export const SESSION_ITEMS_RETRIEVAL_TOOL_NAME = "context_search in knowledge items added to session.";

/**
 * Cuts long strings in the chunks' `item_fields` (see truncateItemFields) of each context's
 * search response. Anything else (an error string, a response without item_fields) is
 * returned as is, so its serialised form is unchanged.
 */
export const truncateSearchResultItemFields = (results: unknown[]): unknown[] =>
  results.map((result) => {
    const chunks = (result as { chunks?: unknown } | null)?.chunks;
    if (!Array.isArray(chunks) || !chunks.some((c) => c?.item_fields)) return result;
    return { ...(result as object), chunks: chunks.map(withTruncatedItemFields) };
  });

export const createSessionItemsRetrievalTool = async ({
  user,
  role,
  contexts,
  items,
}: {
  user?: User;
  role?: string;
  contexts: ExuluContext[];
  items: string[];
}): Promise<ExuluTool | undefined> => {
  console.log("[EXULU] Session search tool created for session", items);

  const sessionItemsRetrievalTool = ExuluTool.internal({
    id: "session_items_information_context_search",
    name: SESSION_ITEMS_RETRIEVAL_TOOL_NAME,
    description: "Context search in knowledge items added to session.",
    inputSchema: z.object({
      query: z
        .string()
        .describe("The query to retrieve information from knowledge items added to the session."),
    }),
    type: "context",
    category: "session",
    config: [],
    execute: async ({ query }: any) => {
      console.log("[EXULU] Session search tool searching for session items", items);

      const set = {};
      for (const item of items) {
        // Items array in session are structured as
        // global ids ('<context_id>/<item_id>').
        const context: string | undefined = item.split("/")[0];

        if (!context) {
          throw new Error(
            "The item added to the project does not have a valid gid with the context id as the prefix before the first slash.",
          );
        }

        const id = item.split("/").slice(1).join("/");
        if (set[context]) {
          set[context].push(id);
        } else {
          set[context] = [id];
        }
      }

      console.log("[EXULU] Session search tool searching through contexts", Object.keys(set));
      // Run retrieval for each context in paralal.
      // todo add typing
      const results = await Promise.all(
        Object.keys(set).map(async (contextName) => {
          const context = contexts.find((context) => context.id === contextName);
          if (!context) {
            console.error(
              "[EXULU] Context not found for project information retrieval tool.",
              contextName,
            );
            return [];
          }
          const itemIds = set[contextName];

          console.log("[EXULU] Session search tool searching through items", itemIds);

          // Run retrieval over the items that are added to
          // the project.
          try {
            return await context.search({
              // todo check if it is more performant to use a concatenation of
              // the query and keywords, or just the keywords, instead of the
              // query itself.
              query: query,
              itemFilters: [
                {
                  id: {
                    in: itemIds,
                  },
                },
              ],
              chunkFilters: [],
              user: user,
              role: role,
              method: "hybridSearch",
              sort: {
                field: "updatedAt",
                direction: "desc",
              },
              trigger: "tool",
              limit: 10,
              page: 1,
            });
          } catch (err) {
            if (isEmbedderNotConfigured(err)) {
              return err.message;
            }
            throw err;
          }
        }),
      );

      // Todo for contexts that dont have an embedder fall back to keyword search.
      console.log("[EXULU] Session search tool results", results);
      return {
        result: JSON.stringify(truncateSearchResultItemFields(results.flat())),
      };
    },
  });

  return sessionItemsRetrievalTool;
};
