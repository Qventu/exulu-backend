/**
 * The `artifacts` helper every tool's execute receives, wired to the real
 * database, object storage and RBAC. The rules are in exulu/artifact-reader.ts;
 * this file only supplies the dependencies.
 *
 * Its own module for the reason tool-upload.ts is: the agent path
 * (convert-exulu-tools-to-ai-sdk-tools.ts) and the direct tool API
 * (exulu/tool-api-route.ts, wired in routes.ts) both build it, and a tool
 * must get the same helper on both.
 */
import { RBACResolver } from "@EE/rbac-resolver";
import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluConfig } from "@SRC/exulu/app";
import { buildToolArtifacts, type ToolArtifacts } from "@SRC/exulu/artifact-reader";
import { postgresClient } from "@SRC/postgres/client";
import { getS3ObjectBytes } from "@SRC/uppy";
import { checkRecordAccess } from "@SRC/utils/check-record-access";

export const buildToolArtifactsFor = (
  exuluConfig: ExuluConfig | undefined,
  user: User | undefined,
  tool: { id: string; name: string },
): ToolArtifacts =>
  buildToolArtifacts(
    {
      getDb: async () => (await postgresClient()).db,
      getBytes: (s3key) => {
        if (!exuluConfig) throw new Error("File storage is not configured on this instance.");
        return getS3ObjectBytes(s3key, exuluConfig);
      },
      // The regular-mode check of GET /shared-artifacts/:name/content
      // (routes.ts), /panel and /access. Those three are kept in step by
      // hand; this is the fourth — if that check changes, change this too.
      mayRead: async (db, row, reader) => {
        const rbac = await RBACResolver(db, "shared_artifact", row.id, row.rights_mode || "private");
        return checkRecordAccess({ ...row, RBAC: rbac }, "read", reader);
      },
    },
    { user, tool },
  );
