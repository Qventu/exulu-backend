import { GraphQLError } from "graphql";
import type { Knex } from "knex";
import type { User } from "@EXULU_TYPES/models/user";
import { exuluApp } from "@SRC/exulu/app/singleton";
import { isLiteLLMEnabled } from "@SRC/exulu/litellm/supervisor";
import {
  parseEmbeddingModels,
  resolveLiteLLMConfigPath,
} from "@SRC/exulu/litellm/parse-embedding-models";
import { global_queues } from "@EE/queues/queues";
import { hasAgentsWriteAccess } from "./utilities/access-control";
import { resolveAvailableQueues, resolveContextQueues } from "./available-queues";
import type { ExuluContext } from "@SRC/exulu/context";
import {
  canManageBase,
  chunkerPresets,
  createKnowledgeBase,
  createMemoryPool,
  defaultMemoryTypes,
  isManagedMemoryPool,
  managedDefinition,
  updateKnowledgeBase,
  type ContextRegistry,
  InvalidKnowledgeField,
  StaleKnowledgeBase,
  KnowledgeBaseNameTaken,
} from "@SRC/exulu/managed-contexts";

export const knowledgeBaseTypes = `
  type MemoryPoolOptions {
    models: [String!]!
    queues: [String!]!
    defaultQueue: String
    types: [String!]!
  }
  input CreateMemoryPoolInput {
    name: String!
    description: String! = ""
    types: [String!]
    model: String
    queue: String
  }
  type KnowledgeBaseOptions {
    filesEnabled: Boolean!
    models: [String!]!
    queues: [String!]!
    defaultQueue: String
    chunkers: [String!]!
  }
  type KnowledgeBaseManagement {
    cover: Int
    canEdit: Boolean!
    revision: Int!
    chunker: String!
  }
  input KnowledgeBaseFieldInput {
    name: String!
    type: String!
    index: Boolean! = false
    enumValues: [String!]
    fileKind: String
  }
  input CreateKnowledgeBaseInput {
    folderId: ID
    name: String!
    cover: Int
    description: String! = ""
    fields: [KnowledgeBaseFieldInput!]! = []
    model: String
    queue: String
    chunker: String! = "sentence"
  }
  input UpdateKnowledgeBaseInput {
    id: ID!
    revision: Int!
    name: String!
    cover: Int
    description: String!
    addFields: [KnowledgeBaseFieldInput!]! = []
  }
`;

export function managementFor(context: ExuluContext, user?: User) {
  const definition = managedDefinition(context);
  if (!definition || isManagedMemoryPool(context)) return null;
  const { revision, chunker, created_by } = definition;
  return { revision, chunker, cover: definition.cover, canEdit: canManageBase(user, created_by) };
}

function compatibleModels(): string[] {
  if (!isLiteLLMEnabled()) return [];
  try {
    // pgvector's HNSW vector_cosine_ops index supports up to 2000 dimensions.
    const models = parseEmbeddingModels(resolveLiteLLMConfigPath());
    return [...new Set(models.filter((m) => m.dimensionality <= 2000).map((m) => m.model_name))];
  } catch (error) {
    console.warn("[EXULU] Could not read embedding models:", (error as Error).message);
    return [];
  }
}

export async function knowledgeBaseOptions(contexts: ExuluContext[], user: User) {
  const { names, embedderQueues } = await resolveContextQueues(contexts);
  // Only an administrator can give Knowledge access to a previously
  // unrelated queue. The mutation recomputes these choices on the server.
  const queues = resolveAvailableQueues(() => exuluApp.get().queues(), Object.values(global_queues))
    .map((q) => q.name)
    .filter((name) => user.super_admin === true || names.has(name));
  let defaultQueue: string | null = null;
  for (const [context, name] of embedderQueues) {
    if (!managedDefinition(context) && queues.includes(name)) {
      defaultQueue = name;
      break;
    }
  }
  return { models: compatibleModels(), queues, defaultQueue, chunkers: chunkerPresets };
}

type Request = { user: User; db: Knex };

export function knowledgeBaseResolvers(registry?: ContextRegistry, filesEnabled = false) {
  const save = async (
    operation: "create" | "update" | "memory",
    input: unknown,
    { db, user }: Request,
  ) => {
    if (
      !registry?.enabled ||
      !canManageBase(user) ||
      (operation === "memory" && !hasAgentsWriteAccess(user))
    )
      throw new Error("Knowledge base management is unavailable.");
    const fields = input as { fields?: { type: string }[]; addFields?: { type: string }[] };
    if (!filesEnabled && (fields.fields ?? fields.addFields)?.some((f) => f.type === "file")) {
      throw new GraphQLError("File uploads are not configured.");
    }
    let id: string;
    try {
      id =
        operation !== "update"
          ? await (operation === "memory" ? createMemoryPool : createKnowledgeBase)(
              db,
              registry.contexts,
              user,
              input,
              await knowledgeBaseOptions(registry.contexts, user),
            )
          : await updateKnowledgeBase(db, registry.code, user, input);
    } catch (error) {
      if (error instanceof InvalidKnowledgeField || error instanceof StaleKnowledgeBase) {
        throw new GraphQLError(error.message, {
          extensions: {
            code:
              error instanceof StaleKnowledgeBase
                ? "KNOWLEDGE_BASE_STALE"
                : "KNOWLEDGE_BASE_FIELD_INVALID",
          },
        });
      }
      if (
        error instanceof KnowledgeBaseNameTaken ||
        (error as { constraint?: string }).constraint === "context_definitions_name"
      ) {
        throw new GraphQLError("This knowledge base name is already in use.", {
          extensions: { code: "KNOWLEDGE_BASE_NAME_TAKEN" },
        });
      }
      throw error;
    }
    await registry.refresh(db);
    return id;
  };
  return {
    options: async (_: unknown, args: unknown, { user }: Request) =>
      registry?.enabled && canManageBase(user)
        ? { ...(await knowledgeBaseOptions(registry.contexts, user)), filesEnabled }
        : null,
    memoryOptions: async (_: unknown, args: unknown, { user }: Request) =>
      registry?.enabled && canManageBase(user) && hasAgentsWriteAccess(user)
        ? { ...(await knowledgeBaseOptions(registry.contexts, user)), types: defaultMemoryTypes }
        : null,
    createMemory: (_: unknown, { input }: { input: unknown }, request: Request) =>
      save("memory", input, request),
    create: (_: unknown, { input }: { input: unknown }, request: Request) =>
      save("create", input, request),
    update: (_: unknown, { input }: { input: unknown }, request: Request) =>
      save("update", input, request),
  };
}
