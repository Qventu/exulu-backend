import { timingSafeEqual } from "node:crypto";
import type { User } from "@EXULU_TYPES/models/user";
import { isExternalUser } from "../external-rate-limit";

export const COMPANION_HEADER = "x-exulu-companion";

export type CompanionRequestState = "absent" | "valid" | "invalid";

/**
 * Classifies a request by the companion header. No header: absent. A header
 * that is empty, repeated, or does not match EXULU_COMPANION_KEY (or no key
 * is configured): invalid. The key is never logged or returned.
 */
export const companionRequestState = (
  headers: Record<string, string | string[] | undefined>,
  env: NodeJS.ProcessEnv = process.env,
): CompanionRequestState => {
  const received = headers[COMPANION_HEADER];
  if (received === undefined) return "absent";
  const expected = env.EXULU_COMPANION_KEY;
  if (typeof received !== "string" || received === "" || !expected) return "invalid";
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return "invalid";
  return timingSafeEqual(a, b) ? "valid" : "invalid";
};

/**
 * Admits only external accounts through the companion. Super admins are
 * refused even if their role is external.
 */
export const admitCompanionUser = (state: CompanionRequestState, user: User): User => {
  if (state === "absent") return user;
  if (state === "invalid") throw new Error("Companion key rejected.");
  if (user.super_admin || !isExternalUser(user)) {
    throw new Error("This account cannot be used through the companion server.");
  }
  return { ...user, via_companion: true };
};
