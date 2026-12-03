import type { ApolloServerPlugin } from "@apollo/server";
import {
  GraphQLError,
  Kind,
  type DocumentNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from "graphql";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import type { User } from "@EXULU_TYPES/models/user";

/**
 * The only root fields a companion request may use, on context-item tables:
 * the names createQueries / createMutations register, lower-cased the same way.
 */
export const companionAllowedOperations = (tables: ExuluTableDefinition[]): Set<string> => {
  const allowed = new Set<string>();
  for (const table of tables) {
    const plural = table.name.plural.toLowerCase();
    const singular = table.name.singular.toLowerCase();
    allowed.add(`${plural}Pagination`);
    allowed.add(`${singular}ById`);
    allowed.add(`${plural}UpdateOneById`);
  }
  return allowed;
};

/**
 * Real field names (never aliases) of the selected operation's root selection
 * set, with fragment spreads and inline fragments expanded.
 */
const fieldNamesOf = (operation: OperationDefinitionNode, document: DocumentNode): string[] => {
  const fragments = new Map<string, SelectionSetNode>();
  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def.selectionSet);
  }
  const names: string[] = [];
  const seen = new Set<string>();
  const walk = (set: SelectionSetNode) => {
    for (const selection of set.selections) {
      if (selection.kind === Kind.FIELD) names.push(selection.name.value);
      else if (selection.kind === Kind.INLINE_FRAGMENT) walk(selection.selectionSet);
      else {
        const name = selection.name.value;
        const fragment = fragments.get(name);
        if (fragment && !seen.has(name)) {
          seen.add(name);
          walk(fragment);
        }
      }
    }
  };
  walk(operation.selectionSet);
  return names;
};

export const rootFieldNames = (document: DocumentNode, operationName?: string | null): string[] => {
  const operations = document.definitions.filter(
    (def): def is OperationDefinitionNode => def.kind === Kind.OPERATION_DEFINITION,
  );
  const operation = operationName
    ? operations.find((op) => op.name?.value === operationName)
    : operations[0];
  return operation ? fieldNamesOf(operation, document) : [];
};

export const companionOperationGuard = (allowed: Set<string>): ApolloServerPlugin<{ user: User }> => ({
  async requestDidStart() {
    return {
      async didResolveOperation({ contextValue, document, operation }) {
        if (!contextValue?.user?.via_companion) return;
        // Fail closed: an operation Apollo did not resolve, or one with no root
        // fields, is refused rather than vacuously permitted.
        const names = operation ? fieldNamesOf(operation, document) : [];
        const permitted =
          names.length > 0 && names.every((name) => name === "__typename" || allowed.has(name));
        if (!permitted) {
          throw new GraphQLError("This operation is not available through the companion server.", {
            extensions: { code: "FORBIDDEN", http: { status: 403 } },
          });
        }
      },
    };
  },
});
