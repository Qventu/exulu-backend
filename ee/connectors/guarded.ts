import { guardedFetch, type GuardedResponse } from "@SRC/exulu/net/guarded-fetch";
import { loadApprovedHosts } from "@EE/invoke-skills/skill-actions/approvals";

export class HostNotApprovedError extends Error {
  host: string;
  constructor(host: string) {
    super(`The address ${host} has not been approved for this instance yet; a super admin can approve it.`);
    this.name = "HostNotApprovedError";
    this.host = host;
  }
}

type FetchOpts = NonNullable<Parameters<typeof guardedFetch>[1]>;

/** guardedFetch, refused with HostNotApprovedError unless the URL's host is approved. Redirects are never followed. */
export const approvedFetch = async (db: any, url: string, opts: FetchOpts = {}): Promise<GuardedResponse> => {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    throw new Error("This is not a valid web address.");
  }
  const approved = await loadApprovedHosts(db);
  if (!approved.some((h) => h.host.toLowerCase() === host)) throw new HostNotApprovedError(host);
  return guardedFetch(url, { ...opts, followRedirects: false });
};

const NO_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** The same as a `fetch`-shaped function (returns a `Response`), for helpers that expect `fetch`. */
export const approvedFetchFn =
  (db: any, opts: { timeoutMs?: number } & Pick<FetchOpts, "requestImpl" | "lookup"> = {}): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const res = await approvedFetch(db, url, {
      ...opts,
      method: init?.method,
      headers,
      body: typeof init?.body === "string" ? init.body : init?.body ? String(init.body) : undefined,
    });
    return new Response(NO_BODY_STATUSES.has(res.status) ? null : new Uint8Array(res.body), {
      status: res.status,
      headers: res.headers,
    });
  }) as typeof fetch;
