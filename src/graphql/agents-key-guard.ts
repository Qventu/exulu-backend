import type { ApolloServerPlugin } from "@apollo/server";
import {
  GraphQLError,
  Kind,
  type DocumentNode,
  type FieldNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from "graphql";
import type { User } from "@EXULU_TYPES/models/user";

/**
 * An agents-scoped API key is a PUBLIC credential: a chat widget ships it in the
 * source of every page it is embedded in. It exists so a browser can run the
 * agents on its allowlist. Through GraphQL it could still read whatever the
 * generic access control lets an API user read, including the instructions,
 * tools and model of its own agents and of every agent with public rights.
 *
 * This guard reduces GraphQL for such a key to what an embedded chat needs:
 *  - open a conversation        agent_sessionsCreateOne, answer `item { id }`
 *  - rate an answer             feedbackCreateOne,       answer `item { id }`
 *  - show the agent's greeting, its starter questions and whether it offers
 *    follow-up suggestions      agentById for an agent on the key's allowlist,
 *                               fields AGENTS_KEY_AGENT_FIELDS only
 * Everything else, introspection included, is refused. Running an agent does
 * not go through GraphQL and is not affected.
 */
export const AGENTS_KEY_AGENT_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "name",
  "welcomemessage",
  "welcomemessage_translations",
  "examples",
  "suggestions_enabled",
]);

const CREATE_OPERATIONS: ReadonlySet<string> = new Set(["agent_sessionsCreateOne", "feedbackCreateOne"]);

export const AGENTS_KEY_REFUSAL = "This operation is not available to an Agents API key.";

type Fragments = Map<string, SelectionSetNode>;

/** The fields of a selection set, fragment spreads and inline fragments expanded. */
const fieldsOf = (set: SelectionSetNode | undefined, fragments: Fragments): FieldNode[] => {
  const fields: FieldNode[] = [];
  const seen = new Set<string>();
  const walk = (current: SelectionSetNode) => {
    for (const selection of current.selections) {
      if (selection.kind === Kind.FIELD) fields.push(selection);
      else if (selection.kind === Kind.INLINE_FRAGMENT) walk(selection.selectionSet);
      else {
        const fragment = fragments.get(selection.name.value);
        if (fragment && !seen.has(selection.name.value)) {
          seen.add(selection.name.value);
          walk(fragment);
        }
      }
    }
  };
  if (set) walk(set);
  return fields;
};

/** The value of a field's `id` argument: a literal, or the variable it names. */
const idArgument = (field: FieldNode, variables: Record<string, unknown>): string | null => {
  const value = field.arguments?.find((arg) => arg.name.value === "id")?.value;
  if (!value) return null;
  if (value.kind === Kind.STRING || value.kind === Kind.INT) return value.value;
  if (value.kind === Kind.VARIABLE) {
    const resolved = variables[value.name.value];
    return typeof resolved === "string" || typeof resolved === "number" ? String(resolved) : null;
  }
  return null;
};

/** Only names from `allowed` (and __typename), each without a selection of its own. */
const onlyLeaves = (fields: FieldNode[], allowed: ReadonlySet<string>): boolean =>
  fields.length > 0 &&
  fields.every(
    (field) => field.name.value === "__typename" || (allowed.has(field.name.value) && !field.selectionSet),
  );

const ID_ONLY: ReadonlySet<string> = new Set(["id"]);

/**
 * Whether an agents-scoped key may run this operation. Fails closed: an
 * operation without root fields, an unknown root field, a field outside the
 * allowed ones or an agent that is not on the key's allowlist is refused.
 */
export const agentsKeyMayRun = (
  document: DocumentNode,
  operation: OperationDefinitionNode | null | undefined,
  variables: Record<string, unknown> | null | undefined,
  agentIds: readonly string[],
): boolean => {
  if (!operation) return false;
  const fragments: Fragments = new Map();
  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def.selectionSet);
  }
  const roots = fieldsOf(operation.selectionSet, fragments);
  if (roots.length === 0) return false;
  return roots.every((root) => {
    const name = root.name.value;
    if (operation.operation === "query" && name === "agentById") {
      const id = idArgument(root, variables ?? {});
      if (id === null || !agentIds.includes(id)) return false;
      return onlyLeaves(fieldsOf(root.selectionSet, fragments), AGENTS_KEY_AGENT_FIELDS);
    }
    if (operation.operation === "mutation" && CREATE_OPERATIONS.has(name)) {
      const answer = fieldsOf(root.selectionSet, fragments);
      return (
        answer.length > 0 &&
        answer.every(
          (field) =>
            field.name.value === "__typename" ||
            (field.name.value === "item" && onlyLeaves(fieldsOf(field.selectionSet, fragments), ID_ONLY)),
        )
      );
    }
    return false;
  });
};

const isAgentsKey = (user: User | undefined): boolean =>
  user?.type === "api" && (user as { scope_mode?: string }).scope_mode === "agents";

export const agentsKeyOperationGuard = (): ApolloServerPlugin<{ user: User }> => ({
  async requestDidStart() {
    return {
      async didResolveOperation({ contextValue, document, operation, request }) {
        const user = contextValue?.user;
        if (!isAgentsKey(user)) return;
        const agentIds = Array.isArray(user.agent_ids) ? user.agent_ids.map(String) : [];
        if (!agentsKeyMayRun(document, operation, request.variables, agentIds)) {
          throw new GraphQLError(AGENTS_KEY_REFUSAL, {
            extensions: { code: "FORBIDDEN", http: { status: 403 } },
          });
        }
      },
    };
  },
});
