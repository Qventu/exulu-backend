import { checkLicense } from "@EE/entitlements";
import { hasAgentsWriteAccess } from "@SRC/graphql/utilities/access-control";
import type { User } from "@EXULU_TYPES/models/user";

export const SIDEKICK_AGENT_ID = "51dec1c0-0000-4000-8000-000000000001";

export const isSidekickLicensed = (): boolean =>
  (checkLicense() as Record<string, boolean>)["sidekick"] === true;

export const canUseSidekick = (user?: User): boolean =>
  isSidekickLicensed() &&
  !!user &&
  user.scope_mode !== "agents" &&
  user.role?.name !== "external" &&
  hasAgentsWriteAccess(user);
