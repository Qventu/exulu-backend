/**
 * `artifacts.read(name)` — how a tool reads a shared artifact.
 *
 * A template that a tool fills (an .xlsx, a .docx) belongs to the customer,
 * and the customer replaces it in the Artifacts screen. The tool reads it by
 * NAME through this helper instead of holding an object key, so a replaced
 * file is picked up on the next call.
 *
 * Two things happen here that a tool should not do by hand:
 *
 *  - The read is checked against the CALLING user, with the same rule the
 *    content route applies. A tool is not a way around an artifact's access
 *    settings.
 *  - The read is recorded on the artifact (`used_by`). That is what the
 *    Artifacts screen shows as "used by" — written by the act of using, so
 *    nobody has to keep it up to date.
 *
 * Both callers that run a tool build it: the agent path
 * (convert-exulu-tools-to-ai-sdk-tools.ts) and POST /tools/:id
 * (tool-api-route.ts). Same reason as tool-upload.ts.
 */
import type { Knex } from "knex";

import type { User } from "@EXULU_TYPES/models/user";

import { usedByAfterUse } from "./artifact-library";
import { canManageShare, deriveFilename, getSharedArtifactByName, isExpired } from "./shared-artifacts";

export type ArtifactReadResult = {
  name: string;
  filename: string;
  contentType: string | null;
  bytes: Uint8Array;
};

export class ArtifactReadError extends Error {
  constructor(
    public readonly code: "not_found" | "expired" | "forbidden" | "missing_file",
    message: string,
  ) {
    super(message);
    this.name = "ArtifactReadError";
  }
}

export type ToolArtifacts = {
  /** Throws ArtifactReadError; never returns partial data. */
  read: (name: string) => Promise<ArtifactReadResult>;
};

export type ArtifactReaderDeps = {
  getDb: () => Promise<Knex>;
  getBytes: (s3key: string) => Promise<Buffer | Uint8Array>;
  /** May `user` read this regular-mode row? (RBACResolver + checkRecordAccess.) */
  mayRead: (db: Knex, row: Record<string, any>, user: User) => Promise<boolean>;
  now?: () => Date;
};

const isNotFound = (e: any): boolean =>
  e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404;

export const buildToolArtifacts = (
  deps: ArtifactReaderDeps,
  caller: { user: User | undefined; tool: { id: string; name: string } },
): ToolArtifacts => ({
  read: async (name) => {
    const db = await deps.getDb();
    const now = deps.now?.() ?? new Date();
    const row = await getSharedArtifactByName(db, name);
    if (!row) throw new ArtifactReadError("not_found", `There is no artifact named "${name}".`);
    if (isExpired(row.expires_at, now)) {
      throw new ArtifactReadError("expired", `The artifact "${name}" has expired.`);
    }

    // public: the name is the capability, as on the content route.
    // password: a tool has no password to offer, so only someone who may
    //   manage the share reads it this way.
    // regular: the caller's own read right.
    const user = caller.user;
    let allowed = row.auth_mode === "public";
    if (!allowed && user?.id) {
      allowed =
        row.auth_mode === "regular"
          ? await deps.mayRead(db, row, user)
          : canManageShare(row, user);
    }
    if (!allowed) {
      throw new ArtifactReadError("forbidden", `You don't have access to the artifact "${name}".`);
    }

    let bytes: Buffer | Uint8Array;
    try {
      bytes = await deps.getBytes(row.s3key);
    } catch (e) {
      if (isNotFound(e)) {
        throw new ArtifactReadError("missing_file", `The file of the artifact "${name}" is not in storage.`);
      }
      throw e;
    }

    // Recording must never fail the read: the tool's caller asked for a file.
    try {
      const usedBy = usedByAfterUse(row.used_by, caller.tool, now);
      if (usedBy) {
        // jsonb: stringified at the db boundary. `updatedAt` is deliberately
        // left alone — "last modified" is about people changing the artifact.
        await db("shared_artifacts").where({ id: row.id }).update({ used_by: JSON.stringify(usedBy) });
      }
    } catch (e) {
      console.error("[EXULU] could not record artifact use", name, e);
    }

    return {
      name: row.name,
      filename: deriveFilename(row.s3key),
      contentType: row.content_type ?? null,
      bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
    };
  },
});
