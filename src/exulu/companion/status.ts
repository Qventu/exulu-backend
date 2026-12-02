/**
 * Measures whether the companion server is reachable and whether its tunnel to
 * this IMP is up. The result never contains the key; the host is the operator's
 * own configuration. Contract: GET https://<host>/_companion/health with the
 * companion header answers 200 {"version": string, "upstream": boolean}.
 */
import { COMPANION_HEADER } from "./request";

export type CompanionStatus =
  | { state: "not_configured" }
  | { state: "unreachable"; host: string; checkedAt: string }
  | { state: "no_tunnel"; host: string; version: string; checkedAt: string }
  | { state: "connected"; host: string; version: string; checkedAt: string };

export type CompanionStatusDeps = {
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  now: () => Date;
};

const HEALTH_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 30_000;
// Bare hostname, optionally with a port. No scheme, path, userinfo or whitespace.
// A version is relayed to the admin UI: short, no whitespace or markup.
const VERSION_RE = /^[\w.+-]{1,32}$/;
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:\d{1,5})?$/;

export const checkCompanion = async (deps: CompanionStatusDeps): Promise<CompanionStatus> => {
  const host = deps.env.EXULU_COMPANION_HOST;
  const key = deps.env.EXULU_COMPANION_KEY;
  if (!host || !key || !HOST_RE.test(host)) return { state: "not_configured" };
  const checkedAt = deps.now().toISOString();
  const unreachable: CompanionStatus = { state: "unreachable", host, checkedAt };
  try {
    const res = await deps.fetch(`https://${host}/_companion/health`, {
      method: "GET",
      headers: { [COMPANION_HEADER]: key },
      redirect: "error",
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    if (res.status !== 200) return unreachable;
    const body: unknown = await res.json();
    if (
      !body ||
      typeof body !== "object" ||
      typeof (body as any).version !== "string" ||
      !VERSION_RE.test((body as any).version) ||
      typeof (body as any).upstream !== "boolean"
    ) {
      return unreachable;
    }
    const { version, upstream } = body as { version: string; upstream: boolean };
    // A companion echoing the key back as (part of) its version is never relayed.
    if (version.includes(key)) return unreachable;
    return { state: upstream ? "connected" : "no_tunnel", host, version, checkedAt };
  } catch {
    return unreachable;
  }
};

/** Per-instance cache: one result is reused for 30 s unless `refresh` is set. */
export const createCompanionStatusCache = (deps: CompanionStatusDeps) => {
  let cached: { at: number; value: CompanionStatus } | null = null;
  return {
    get: async (refresh = false): Promise<CompanionStatus> => {
      const t = deps.now().getTime();
      if (!refresh && cached && t - cached.at < CACHE_TTL_MS && t >= cached.at) return cached.value;
      const value = await checkCompanion(deps);
      cached = { at: t, value };
      return value;
    },
  };
};

export const cachedCompanionStatus = createCompanionStatusCache({
  env: process.env,
  fetch: globalThis.fetch,
  now: () => new Date(),
});
