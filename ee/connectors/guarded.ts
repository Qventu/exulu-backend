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
