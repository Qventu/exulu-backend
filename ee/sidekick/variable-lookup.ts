/**
 * Looks a stored variable up by its exact name, as the acting user. Shared by
 * the settings tool and the agent tools; it returns whether the variable
 * exists, never its value.
 */
import type { User } from "@EXULU_TYPES/models/user";
import type { runGraphqlAs } from "@SRC/graphql/in-process";

// Same document the frontend sends: GetVariablesLite (with a name filter).
const VARIABLE_BY_NAME = `
  query SidekickVariableByName($filters: [FilterVariable]) {
    variablesPagination(page: 1, limit: 1, filters: $filters) {
      items { id name }
    }
  }
`;

export type VariableLookup = { exists: boolean } | { errors: Array<{ message: string }> };

export const STORED_KEYS_UNCHECKED = "The stored keys could not be checked. Try again.";

/** A lookup that throws becomes an error entry (never the thrown message), so the tool answers `sidekick_error`. */
export const lookupVariableByName = async (run: typeof runGraphqlAs, user: User, name: string): Promise<VariableLookup> => {
  let out: Awaited<ReturnType<typeof runGraphqlAs>>;
  try {
    out = await run(user, VARIABLE_BY_NAME, { filters: [{ name: { eq: name } }] });
  } catch {
    return { errors: [{ message: STORED_KEYS_UNCHECKED }] };
  }
  if (out.errors?.length) return { errors: out.errors as Array<{ message: string }> };
  const items = (out.data?.variablesPagination as { items?: Array<{ name?: string }> } | undefined)?.items ?? [];
  return { exists: items.some((item) => item.name === name) };
};
