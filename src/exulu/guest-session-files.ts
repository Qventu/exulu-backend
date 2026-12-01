import { MAX_ADOPT_UPLOAD_BYTES } from "./session-file-adopt";

/**
 * Session files for guests of a published agent.
 *
 * Only for guests who sign in (guest_auth_mode "regular"): they have an
 * account and a stored session of their own, so a file has an owner and the
 * session's access rule protects it. Anonymous and password links have
 * neither and stay without files.
 *
 * There is no separate switch: an agent with a file sandbox offers it to its
 * signed-in guests as it does to everyone else.
 */
export type GuestFilesAgent = {
  guest_access?: boolean | null;
  guest_auth_mode?: string | null;
  sandbox_enabled?: boolean | null;
  active?: boolean | null;
};

/** What the public projection reports: sandbox on and guests sign in. */
export function guestFilesEnabled(agent: GuestFilesAgent | null | undefined): boolean {
  return agent?.sandbox_enabled === true && (agent.guest_auth_mode || "regular") === "regular";
}

/** The full rule for an external account touching a session's files. */
export function agentAllowsGuestFiles(agent: GuestFilesAgent | null | undefined): boolean {
  return agent?.guest_access === true && agent.active !== false && guestFilesEnabled(agent);
}

/** One file, the same cap the files panel applies in the browser. */
export const GUEST_MAX_FILE_BYTES = MAX_ADOPT_UPLOAD_BYTES;
/** Per session, so one guest account cannot fill the store through one chat. */
export const GUEST_MAX_SESSION_FILES = 50;
export const GUEST_MAX_SESSION_BYTES = 250 * 1024 * 1024;

/** Why a guest may not add another file to this session, or undefined. */
export function guestUploadRefusal(objects: { size: number }[]): string | undefined {
  if (objects.length >= GUEST_MAX_SESSION_FILES) {
    return `This conversation already holds ${GUEST_MAX_SESSION_FILES} files. Remove one or start a new conversation.`;
  }
  const total = objects.reduce((sum, object) => sum + (object.size || 0), 0);
  if (total >= GUEST_MAX_SESSION_BYTES) {
    return "This conversation's file storage is full. Remove a file or start a new conversation.";
  }
  return undefined;
}

/** True when an uploaded object is larger than a guest may keep. */
export function guestFileTooLarge(size: number | undefined): boolean {
  return typeof size === "number" && size > GUEST_MAX_FILE_BYTES;
}
