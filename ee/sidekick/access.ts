import { checkLicense } from "@EE/entitlements";
import { hasAgentsWriteAccess } from "@SRC/graphql/utilities/access-control";
import type { User } from "@EXULU_TYPES/models/user";

export const SIDEKICK_AGENT_ID = "51dec1c0-0000-4000-8000-000000000001";

/**
 * Whether `value` names the Sidekick. Postgres compares uuids without regard
 * to case, so an id in upper or mixed case names the same agent; compare every
 * caller-supplied id through this, never with `===`.
 */
export const isSidekickAgentId = (value: unknown): boolean =>
  typeof value === "string" && value.toLowerCase() === SIDEKICK_AGENT_ID;

export const isSidekickLicensed = (): boolean =>
  (checkLicense() as Record<string, boolean>)["sidekick"] === true;

export const canUseSidekick = (user?: User): boolean =>
  isSidekickLicensed() &&
  !!user &&
  user.scope_mode !== "agents" &&
  user.role?.name !== "external" &&
  hasAgentsWriteAccess(user);
