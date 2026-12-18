import { graphql, type GraphQLSchema } from "graphql";
import type { User } from "@EXULU_TYPES/models/user";
import { postgresClient } from "@SRC/postgres/client";

/**
 * The request handed to resolvers. It is empty on purpose: request-dependent
 * paths fail closed under in-process execution. The known case is the
 * super-admin validation in the create/update/remove mutations, which
 * authenticates the HTTP request and so rejects here. The Sidekick must never
 * grant or remove super admin.
 */
export const IN_PROCESS_REQUEST = Object.freeze({});

let currentSchema: GraphQLSchema | undefined;

export const setGraphqlSchema = (schema: GraphQLSchema): void => {
  currentSchema = schema;
};

export const getGraphqlSchema = (): GraphQLSchema | undefined => currentSchema;

/**
 * Executes a GraphQL operation in-process with the given user as the acting
 * user, so every resolver-level access check applies exactly as for the UI.
 * The request is empty (IN_PROCESS_REQUEST); see its comment.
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
    contextValue: { db, user, req: IN_PROCESS_REQUEST },
  });
  return {
    data: result.data as Record<string, unknown> | null | undefined,
    errors: result.errors?.map((e) => ({ message: e.message })),
  };
};
