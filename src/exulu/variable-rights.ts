import type { User } from "@EXULU_TYPES/models/user";

/** Write: a super admin or a role with variables write. */
export const canWriteVariables = (user?: User): boolean =>
  !!user && (user.super_admin === true || user.role?.variables === "write");
