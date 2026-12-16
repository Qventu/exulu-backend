import { graphql, type GraphQLSchema } from "graphql";
import type { User } from "@EXULU_TYPES/models/user";
import { postgresClient } from "@SRC/postgres/client";

let currentSchema: GraphQLSchema | undefined;

export const setGraphqlSchema = (schema: GraphQLSchema): void => {
  currentSchema = schema;
};

/**
 * Executes a GraphQL operation in-process with the given user as the acting
 * user, so every resolver-level access check applies exactly as for the UI.
 * The request object is empty: resolvers must not read the request from the context.
 */
export const runGraphqlAs = async (
  user: User,
  source: string,
  variables?: Record<string, unknown>,
): Promise<{
  data?: Record<string, unknown> | null;
  errors?: Array<{ message: string }>;
}> => {
  if (!currentSchema) {
    return { errors: [{ message: "GraphQL schema is not ready." }] };
  }
  const { db } = await postgresClient();
  const result = await graphql({
    schema: currentSchema,
    source,
    variableValues: variables,
    contextValue: { db, user, req: {} },
  });
  return {
    data: result.data as Record<string, unknown> | null | undefined,
    errors: result.errors?.map((e) => ({ message: e.message })),
  };
};
