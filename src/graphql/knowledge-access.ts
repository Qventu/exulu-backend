import { knowledgeFile } from "@SRC/exulu/knowledge-files";
import type { ExuluConfig } from "@SRC/exulu/app";
import { GraphQLError } from "graphql";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluContext } from "@SRC/exulu/context";
import { checkMemoryBase } from "@SRC/exulu/memory/memory-base";
import { managedDefinition, isManagedMemoryPool } from "@SRC/exulu/managed-contexts";
import {
  hasAgentsReadAccess,
  hasAgentsWriteAccess,
  hasKnowledgeReadAccess,
  hasKnowledgeWriteAccess,
} from "./utilities/access-control";

// Transcripts and the separate Memory workspace use some of the same
// generated item operations. Their own access rules and row grants still
// apply. A user-defined field called "type" must never change a base's ACL.
export function isMemoryWorkspace(context?: ExuluContext) {
  return (
    !!context &&
    (!managedDefinition(context) || isManagedMemoryPool(context)) &&
    checkMemoryBase(context).ok
  );
}

export function canReadContext(context: ExuluContext, user?: User) {
  return (
    hasKnowledgeReadAccess(user) ||
    (!!user &&
      user.scope_mode !== "agents" &&
      (context.id === "transcriptions" ||
        (isMemoryWorkspace(context) && hasAgentsReadAccess(user))))
  );
}

type Resolver = (parent: unknown, args: any, request: { user?: User }, info: any) => unknown;

/** Guard the direct GraphQL API only. Agent retrieval and the SDK continue
 * to enforce their own context selection and per-item grants. */
export function guardKnowledgeOperations(
  table: ExuluTableDefinition,
  context: ExuluContext | undefined,
  operations: Record<string, Resolver>,
  level: "read" | "write",
  config?: ExuluConfig,
) {
  if (!["items", "entity_type_settings", "context_folders"].includes(table.type ?? "")) return;
  const prefix = table.name.plural.toLowerCase();
  const memory = isMemoryWorkspace(context);
  const files = context && managedDefinition(context)?.fields.filter((f) => f.type === "file");
  const grant = level === "read" ? hasKnowledgeReadAccess : hasKnowledgeWriteAccess;
  for (const [name, resolve] of Object.entries(operations)) {
    // The generator also returns global operations like setTranscriptsSettings.
    if (!name.startsWith(prefix) && !name.startsWith(table.name.singular.toLowerCase())) continue;
    const action = name.slice(prefix.length);
    const shared = [
      "Pagination",
      "ById",
      "UpdateOneById",
      "RemoveOneById",
      "BulkUpdateRBAC",
    ].includes(action);
    operations[name] = (parent, args, request, info) => {
      const user = request?.user;
      // The Apollo companion allowlist and explicit record grants enforce its
      // independent, narrower access contract.
      const companion =
        user?.via_companion &&
        table.type === "items" &&
        ["Pagination", "ById", "UpdateOneById"].includes(action);
      const workspace =
        shared &&
        user &&
        user.scope_mode !== "agents" &&
        (context?.id === "transcriptions" ||
          (memory && (level === "read" ? hasAgentsReadAccess(user) : hasAgentsWriteAccess(user))));
      if (!grant(user) && !companion && !workspace) {
        throw new GraphQLError(`Knowledge ${level} access required.`, {
          extensions: { code: "FORBIDDEN" },
        });
      }
      if (files && config && args?.input) {
        for (const field of files) {
          const key = args.input[field.name + "_s3key"];
          if (key) knowledgeFile(key, field.fileKind ?? "documents", config);
        }
      }
      return resolve(parent, args, request, info);
    };
  }
}
