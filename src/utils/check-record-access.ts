import type { User } from "@EXULU_TYPES/models/user";

const checkRecordAccessCache = new Map<
  string,
  {
    hasAccess: boolean;
    expiresAt: Date;
  }
>();

/**
 * Does a grant cover a request? `write` includes `read`: whoever may change a
 * record may also open it. Until 2026-12-07 the grant had to EQUAL the
 * request, so a user an agent was shared with as "write" could not read it
 * by id, and the agent's detail panel stayed on its loading state.
 */
const grants = (granted: "read" | "write" | "none", request: "read" | "write"): boolean =>
  granted === "write" || (granted === "read" && request === "read");

export const checkRecordAccess = async (
  record: any,
  request: "read" | "write",
  user?: User,
): Promise<boolean> => {
  const setRecordAccessCache = (hasAccess: boolean) => {
    checkRecordAccessCache.set(`${record.id}-${request}-${user?.id}`, {
      hasAccess: hasAccess,
      expiresAt: new Date(Date.now() + 1000 * 60 * 1), // 1 minute
    });
  };

  const cachedAccess = checkRecordAccessCache.get(`${record.id}-${request}-${user?.id}`);
  if (cachedAccess && cachedAccess.expiresAt > new Date()) {
    return cachedAccess.hasAccess;
  }
  // Check access rights
  const isPublic = record.rights_mode === "public";
  const byUsers = record.rights_mode === "users";
  const byRoles = record.rights_mode === "roles";
  const byTeams = record.rights_mode === "teams";

  const createdBy =
    typeof record.created_by === "string" ? record.created_by : record.created_by?.toString();
  const isCreator = user ? createdBy === user.id.toString() : false;
  const isAdmin = user ? user.super_admin : false;
  const isApi = user ? user.type === "api" : false;
  // An API key gets no bypass for being a key. A super-admin key passes as
  // `isAdmin` above, like a super-admin person; any other admin-scope key
  // acts with its role, team and grants below — a key issued by a
  // non-super-admin must not see more than its issuer (2026-12-07).
  // Agents-scoped API keys may read agents whose id is in their allowlist.
  const isAgentsScopedApi =
    isApi &&
    user!.scope_mode === "agents" &&
    request === "read" &&
    Array.isArray(user!.agent_ids) &&
    user!.agent_ids.includes(String(record.id));

  let hasAccess: "read" | "write" | "none" = "none";

  if (isPublic || isCreator || isAdmin || isAgentsScopedApi) {
    setRecordAccessCache(true);
    return true;
  }

  if (byUsers) {
    if (!user) {
      setRecordAccessCache(false);
      return false;
    }
    hasAccess =
      (record.RBAC?.users?.find((x) => x.id === user.id)?.rights as "read" | "write" | "none") ||
      "none";
    if (!grants(hasAccess, request)) {
      console.error(
        `[EXULU] Your current user ${user.id} does not have access to this record, current access type is: ${hasAccess}.`,
      );
      setRecordAccessCache(false);
      return false;
    } else {
      setRecordAccessCache(true);
      return true;
    }
  }

  if (byRoles) {
    if (!user) {
      setRecordAccessCache(false);
      return false;
    }
    hasAccess =
      (record.RBAC?.roles?.find((x) => x.id === user.role?.id)?.rights as
        | "read"
        | "write"
        | "none") || "none";
    if (!grants(hasAccess, request)) {
      console.error(
        `[EXULU] Your current role ${user.role?.name} does not have access to this record, current access type is: ${hasAccess}.`,
      );
      setRecordAccessCache(false);
      return false;
    } else {
      setRecordAccessCache(true);
      return true;
    }
  }

  if (byTeams) {
    if (!user) {
      setRecordAccessCache(false);
      return false;
    }
    hasAccess =
      (record.RBAC?.teams?.find((x) => x.id === user.team?.id)?.rights as
        | "read"
        | "write"
        | "none") || "none";
    if (!grants(hasAccess, request)) {
      console.error(
        `[EXULU] Your current team ${user.team?.name} does not have access to this record, current access type is: ${hasAccess}.`,
      );
      setRecordAccessCache(false);
      return false;
    } else {
      setRecordAccessCache(true);
      return true;
    }
  }
  // todo add projects
  setRecordAccessCache(false);
  return false;
};
