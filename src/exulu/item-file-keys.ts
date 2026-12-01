import { mayReadGenericS3Key, mayUseGenericS3Route } from "@SRC/uppy";

type Caller = { id?: number | string; type?: string; super_admin?: boolean };

/**
 * The `_s3key` columns of an item write whose object the caller could not
 * download themselves (the rule of `GET /s3/download`): another user's
 * `user_<id>/` upload, a project file, the backend-internal derived store.
 * Values are in the stored "bucket/key" form.
 */
export function unreadableFileKeyColumns(
  input: Record<string, unknown>,
  user: Caller | undefined,
  s3prefix?: string | null,
): string[] {
  const caller = user ?? {};
  return Object.entries(input)
    .filter(([column, value]) => column.endsWith("_s3key") && typeof value === "string" && value !== "")
    .filter(([, value]) => {
      const stored = value as string;
      const key = stored.slice(stored.indexOf("/") + 1);
      if (!stored.includes("/") || !key) return true;
      return !mayUseGenericS3Route(key, caller, s3prefix) || !mayReadGenericS3Key(key, caller, s3prefix);
    })
    .map(([column]) => column);
}

/**
 * An item hands its source document to everyone who may read the item, so a
 * write must not attach an object the writer cannot read: it would otherwise
 * turn "may write items" into "may read any upload". A key the item already
 * stores is left alone, so saving an item somebody else uploaded the document
 * for keeps working; `loadExisting` is only called when a key needs that check.
 */
export async function assertItemFileKeysReadable(deps: {
  input: Record<string, unknown>;
  user: Caller | undefined;
  s3prefix?: string | null;
  loadExisting: () => Promise<Record<string, unknown> | null | undefined>;
}): Promise<void> {
  const flagged = unreadableFileKeyColumns(deps.input, deps.user, deps.s3prefix);
  if (flagged.length === 0) return;
  const existing = await deps.loadExisting();
  const refused = flagged.filter((column) => existing?.[column] !== deps.input[column]);
  if (refused.length > 0) {
    throw new Error(
      `Not allowed to attach the file in ${refused.join(", ")}: it is not one of your own uploads or a shared file.`,
    );
  }
}
