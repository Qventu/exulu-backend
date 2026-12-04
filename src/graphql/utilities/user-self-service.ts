/**
 * The columns of the `users` table a signed-in person may write on their OWN
 * row without `users: write` on their role.
 *
 * Favourites, the recently-viewed list and the personal system prompt are
 * saved through the generic `usersUpdateOne` / `usersUpdateOneById`
 * mutations, whose write check otherwise reserves the whole table for user
 * administrators — so for everyone else the star flipped, the mutation failed
 * and the UI reverted. These are personal preferences: they change nothing
 * about what the person may see or do, and nothing for anyone else.
 *
 * Keep it that way when adding to this list. Anything that identifies,
 * authenticates or authorises a user (role, team, super_admin, email,
 * password, type, status, the api key and its scope, provider tokens) must
 * never appear here.
 */
export const USER_SELF_SERVICE_FIELDS = [
  "favourite_agents",
  "favourite_projects",
  "favourite_contexts",
  "favourite_items",
  "favourite_artifacts",
  "recently_viewed_items",
  "personal_system_prompt",
] as const;

const sameId = (a: unknown, b: unknown) =>
  a !== undefined && a !== null && b !== undefined && b !== null && String(a) === String(b);

// True only for a filter that reads `id = <own id>` and nothing else: one
// filter, one column, one operator. Anything looser (another column, a second
// operator, an or/and group, an `in` list) could match a different row.
const pinsOwnId = (where: unknown, userId: unknown) => {
  const filters = Array.isArray(where) ? where : [where];
  if (filters.length !== 1) return false;
  const filter = filters[0];
  if (!filter || typeof filter !== "object") return false;
  const columns = Object.keys(filter);
  if (columns.length !== 1 || columns[0] !== "id") return false;
  const operators = (filter as Record<string, unknown>).id;
  if (!operators || typeof operators !== "object") return false;
  const names = Object.keys(operators);
  if (names.length !== 1 || names[0] !== "eq") return false;
  return sameId((operators as Record<string, unknown>).eq, userId);
};

/**
 * Whether a write is a signed-in person changing nothing but their own
 * preferences (see USER_SELF_SERVICE_FIELDS). Purely a decision: the caller
 * still runs every other check.
 *
 * - `rowId` is the id of the row that will actually be written.
 * - `inputKeys` are the keys of the input as the client sent it, before the
 *   resolver strips or rewrites any. One key outside the list, or no key at
 *   all, and this is not a self-service write.
 * - `where` is passed by the mutation that locates its row through a filter;
 *   the filter must then pin the caller's own id as well, so that a looser
 *   filter cannot be used to probe which row it happens to match first.
 *
 * API keys are left out: a key is a `users` row too, but it is a machine
 * credential managed by administrators, with no favourites or personal prompt
 * of its own. So is a request forwarded by the companion server, which has
 * its own, stricter write rule.
 */
export const isOwnUserSelfServiceWrite = ({
  tableNamePlural,
  user,
  rowId,
  inputKeys,
  where,
}: {
  tableNamePlural: string;
  user: any;
  rowId: unknown;
  inputKeys: string[];
  where?: unknown;
}): boolean => {
  if (tableNamePlural !== "users") return false;
  if (!user || user.type === "api" || user.via_companion === true) return false;
  if (!sameId(rowId, user.id)) return false;
  if (where !== undefined && !pinsOwnId(where, user.id)) return false;
  if (!Array.isArray(inputKeys) || inputKeys.length === 0) return false;
  const allowed: readonly string[] = USER_SELF_SERVICE_FIELDS;
  return inputKeys.every((key) => allowed.includes(key));
};
