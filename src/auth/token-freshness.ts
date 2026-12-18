export const DEFAULT_PERSONAL_TOKEN_MAX_AGE_DAYS = 90;

/**
 * Maximum age of a personal token in whole days. Optional override via
 * PERSONAL_TOKEN_MAX_AGE_DAYS: parsed with Number(), floored, and accepted only
 * within 1..3650; anything else falls back to the default. Same rule as the
 * frontend signer. Read at call time, never at import time.
 */
export function personalTokenMaxAgeDays(
  env: Record<string, string | undefined> = process.env,
): number {
  const days = Math.floor(Number(env.PERSONAL_TOKEN_MAX_AGE_DAYS));
  if (!Number.isFinite(days) || days < 1 || days > 3650) {
    return DEFAULT_PERSONAL_TOKEN_MAX_AGE_DAYS;
  }
  return days;
}

export type TokenFreshness =
  | { ok: true }
  | { ok: false; reason: "no-iat" | "invalidated" | "expired" };

export function checkTokenFreshness(
  payload: { iat?: unknown },
  user: { tokens_valid_after?: Date | string | null },
  now: Date,
  maxAgeDays: number,
): TokenFreshness {
  const iat = payload.iat;
  if (typeof iat !== "number" || !Number.isFinite(iat)) {
    return { ok: false, reason: "no-iat" };
  }

  if (user.tokens_valid_after) {
    const cutoffMs = new Date(user.tokens_valid_after).getTime();
    // An unreadable cutoff fails closed.
    if (!Number.isFinite(cutoffMs) || iat < Math.floor(cutoffMs / 1000)) {
      return { ok: false, reason: "invalidated" };
    }
  }

  const oldestAllowed = Math.floor(now.getTime() / 1000) - maxAgeDays * 86400;
  if (iat < oldestAllowed) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true };
}
