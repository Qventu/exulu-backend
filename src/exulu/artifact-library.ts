/**
 * The artifact library: what turns the flat list of shares into something a
 * team can keep in order — a display title, a description, tags, one
 * collection, an explicit kind ("template"), an archive flag, a short version
 * history, usage, and a record of which tools read an artifact.
 *
 * Pure: no database, no storage, no clock of its own. The routes
 * (routes.ts PATCH/settings/content, shared-artifact-create-route.ts,
 * artifact-library-routes.ts) call in here and own every side effect, the
 * same split as shared-artifacts.ts.
 *
 * Every json column of this feature is read through a coercing reader below.
 * Not defensive for its own sake: `agent_slots` on the same table already
 * showed what an unstringified jsonb write does (see readAgentSlots in
 * shared-artifacts.ts), and these columns arrive on existing rows as NULL.
 */
import { deriveFilename } from "./shared-artifacts";

/** A share keeps its current file plus this many older ones: five files in all. */
export const MAX_OLDER_VERSIONS = 4;
/** `used_by` is a recency list, not a log. */
export const MAX_USED_BY = 10;
/** Days of per-day open counts kept on the row. The UI asks for 30. */
export const OPENS_KEPT_DAYS = 60;

export const TITLE_MAX = 120;
export const DESCRIPTION_MAX = 500;
export const COLLECTION_MAX = 80;
export const TAGS_MAX = 10;
export const TAG_MAX = 40;

/** The kinds a caller may set. Everything else is derived from the file by the UI. */
export const EXPLICIT_KINDS = new Set(["template"]);

export type DetailsInput = {
  title?: unknown;
  description?: unknown;
  tags?: unknown;
  collection?: unknown;
  kind?: unknown;
  archived?: unknown;
};

const parseJson = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
};

/** Trimmed, lowercased, deduplicated, order kept. */
export const normalizeTags = (tags: readonly string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase().replace(/\s+/g, " ");
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
};

export const readTags = (value: unknown): string[] => {
  const parsed = parseJson(value);
  return Array.isArray(parsed) ? normalizeTags(parsed.filter((t): t is string => typeof t === "string")) : [];
};

const optionalText = (
  value: unknown,
  field: string,
  max: number,
): { ok: true; value: string | null } | { ok: false; message: string } => {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, message: `${field} must be a string or null.` };
  const text = value.trim();
  if (text.length > max) return { ok: false, message: `${field} must be at most ${max} characters.` };
  return { ok: true, value: text === "" ? null : text };
};

/**
 * Validates the library fields of a create or update body and returns the
 * column patch for the ones that were given. Fields that are absent
 * (`undefined`) are left out of the patch, so a PATCH that only changes the
 * access mode does not touch the title.
 *
 * `tags` comes back as a plain array: stringifying it for the jsonb column is
 * the route's job, at the db boundary, like `agent_slots`.
 */
export const planDetails = (
  input: DetailsInput,
  now: Date,
): { ok: true; patch: Record<string, unknown> } | { ok: false; message: string } => {
  const patch: Record<string, unknown> = {};

  for (const [field, max] of [
    ["title", TITLE_MAX],
    ["description", DESCRIPTION_MAX],
    ["collection", COLLECTION_MAX],
  ] as const) {
    if (input[field] === undefined) continue;
    const result = optionalText(input[field], field, max);
    if (!result.ok) return result;
    patch[field] = result.value;
  }

  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.some((t) => typeof t !== "string")) {
      return { ok: false, message: "tags must be an array of strings." };
    }
    const tags = normalizeTags(input.tags as string[]);
    if (tags.length > TAGS_MAX) return { ok: false, message: `At most ${TAGS_MAX} tags.` };
    const long = tags.find((t) => t.length > TAG_MAX);
    if (long) return { ok: false, message: `A tag must be at most ${TAG_MAX} characters.` };
    patch.tags = tags;
  }

  if (input.kind !== undefined) {
    if (input.kind !== null && !(typeof input.kind === "string" && EXPLICIT_KINDS.has(input.kind))) {
      return { ok: false, message: `kind must be one of ${[...EXPLICIT_KINDS].join(", ")}, or null.` };
    }
    patch.kind = input.kind;
  }

  if (input.archived !== undefined) {
    if (typeof input.archived !== "boolean") return { ok: false, message: "archived must be true or false." };
    patch.archived_at = input.archived ? now : null;
  }

  return { ok: true, patch };
};

/** The library fields of a row, as every response reports them. */
export const detailsOf = (row: Record<string, unknown>) => ({
  title: typeof row.title === "string" && row.title ? row.title : null,
  description: typeof row.description === "string" && row.description ? row.description : null,
  tags: readTags(row.tags),
  collection: typeof row.collection === "string" && row.collection ? row.collection : null,
  kind: typeof row.kind === "string" && row.kind ? row.kind : null,
  archived_at: (row.archived_at as string | Date | null | undefined) ?? null,
});

// --- versions -------------------------------------------------------------

/**
 * A file that used to be the share's content. `replaced_at` / `replaced_by`
 * say when and by whom it stopped being current — that is the question a
 * person has when looking at the list ("who replaced this, and when").
 */
export type ArtifactVersion = {
  s3key: string;
  content_type: string | null;
  replaced_at: string;
  replaced_by: number | null;
};

export const readVersions = (value: unknown): ArtifactVersion[] => {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed)) return [];
  const out: ArtifactVersion[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const { s3key, content_type, replaced_at, replaced_by } = entry as Record<string, unknown>;
    if (typeof s3key !== "string" || !s3key) continue;
    out.push({
      s3key,
      content_type: typeof content_type === "string" ? content_type : null,
      replaced_at: typeof replaced_at === "string" ? replaced_at : new Date(0).toISOString(),
      replaced_by: typeof replaced_by === "number" ? replaced_by : null,
    });
  }
  return out;
};

type RowWithFile = { s3key: string; content_type?: string | null; versions?: unknown };

/**
 * The version list after the share is pointed at `nextKey`: the file that was
 * current moves to the front, and the list is cut to MAX_OLDER_VERSIONS.
 *
 * Returns `null` when nothing changes (same key), so a PATCH that resends the
 * current key does not create a version of itself.
 *
 * A key appears at most once: restoring an older file takes it OUT of the list
 * (it is current again) rather than leaving a second reference behind.
 *
 * Trimming drops the reference only. The object stays in storage: a share may
 * point at a session file its owner still uses, and nothing here can tell.
 * That matches delete and replace, which have never removed objects either.
 */
export const versionsAfterReplace = (
  row: RowWithFile,
  nextKey: string,
  userId: number | null,
  now: Date,
): ArtifactVersion[] | null => {
  if (nextKey === row.s3key) return null;
  const previous: ArtifactVersion = {
    s3key: row.s3key,
    content_type: row.content_type ?? null,
    replaced_at: now.toISOString(),
    replaced_by: userId,
  };
  const older = readVersions(row.versions).filter((v) => v.s3key !== nextKey && v.s3key !== row.s3key);
  return [previous, ...older].slice(0, MAX_OLDER_VERSIONS);
};

/**
 * Makes an older file current again. `null` when `s3key` is not one of the
 * row's versions — the route answers 404, and never points a share at a key
 * that was not already its own content.
 */
export const planRestore = (
  row: RowWithFile,
  s3key: string,
  userId: number | null,
  now: Date,
): { s3key: string; content_type: string | null; versions: ArtifactVersion[] } | null => {
  const target = readVersions(row.versions).find((v) => v.s3key === s3key);
  if (!target) return null;
  const versions = versionsAfterReplace(row, target.s3key, userId, now);
  if (!versions) return null;
  return { s3key: target.s3key, content_type: target.content_type, versions };
};

export const versionFilename = (version: { s3key: string }): string => deriveFilename(version.s3key);

// --- opens ----------------------------------------------------------------

export type OpenCounts = Record<string, number>;

const dayOf = (date: Date): string => date.toISOString().slice(0, 10);

export const readOpens = (value: unknown): OpenCounts => {
  const parsed = parseJson(value);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const out: OpenCounts = {};
  for (const [day, count] of Object.entries(parsed as Record<string, unknown>)) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(day) && typeof count === "number" && Number.isFinite(count) && count > 0) {
      out[day] = Math.floor(count);
    }
  }
  return out;
};

const cutoffDay = (now: Date, days: number): string => {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCDate(cutoff.getUTCDate() - (days - 1));
  return dayOf(cutoff);
};

/** Opens within the last `days` days, today included. */
export const opensInLastDays = (value: unknown, now: Date, days: number): number => {
  const from = cutoffDay(now, days);
  const today = dayOf(now);
  let total = 0;
  for (const [day, count] of Object.entries(readOpens(value))) {
    if (day >= from && day <= today) total += count;
  }
  return total;
};

/**
 * The per-day counts after one more open today, with days older than
 * OPENS_KEPT_DAYS dropped. Read-modify-write: two opens in the same instant
 * can lose one count. That is accepted — this is a usage hint in a list, and
 * the alternative is a table of its own for a number nobody bills on.
 */
export const opensAfterOpen = (value: unknown, now: Date): OpenCounts => {
  const from = cutoffDay(now, OPENS_KEPT_DAYS);
  const today = dayOf(now);
  const out: OpenCounts = {};
  for (const [day, count] of Object.entries(readOpens(value))) {
    if (day >= from && day <= today) out[day] = count;
  }
  out[today] = (out[today] ?? 0) + 1;
  return out;
};

/** `?preview=1` marks a thumbnail or list preview: served, but not an open. */
export const isPreviewRequest = (query: Record<string, unknown> | undefined): boolean => {
  const flag = query?.preview;
  return flag === "1" || flag === "true";
};

// --- used by ----------------------------------------------------------------

/** A tool that read the artifact. Recorded on read, never entered by hand. */
export type ArtifactUse = { type: "tool"; id: string; name: string; at: string };

export const readUsedBy = (value: unknown): ArtifactUse[] => {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed)) return [];
  const out: ArtifactUse[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const { type, id, name, at } = entry as Record<string, unknown>;
    if (type !== "tool" || typeof id !== "string" || !id) continue;
    out.push({
      type,
      id,
      name: typeof name === "string" && name ? name : id,
      at: typeof at === "string" ? at : new Date(0).toISOString(),
    });
  }
  return out;
};

/** How stale a recorded use may get before a new read rewrites the row. */
export const USE_REFRESH_MS = 24 * 60 * 60 * 1000;

/**
 * The `used_by` list after `use`, newest first, one entry per tool, capped.
 * `null` when the row already says so recently enough: an export tool is
 * called many times a day, and a row write per call would be pure churn.
 */
export const usedByAfterUse = (
  value: unknown,
  use: { id: string; name: string },
  now: Date,
): ArtifactUse[] | null => {
  const current = readUsedBy(value);
  const existing = current.find((u) => u.id === use.id);
  if (
    existing &&
    existing.name === use.name &&
    now.getTime() - new Date(existing.at).getTime() < USE_REFRESH_MS
  ) {
    return null;
  }
  const entry: ArtifactUse = { type: "tool", id: use.id, name: use.name, at: now.toISOString() };
  return [entry, ...current.filter((u) => u.id !== use.id)].slice(0, MAX_USED_BY);
};

// --- people -----------------------------------------------------------------

export type PersonRef = { id: number; name: string };

/** A user row as the library needs it; all name parts optional. */
export type UserNameRow = {
  id: number | string;
  firstname?: string | null;
  lastname?: string | null;
  name?: string | null;
};

/**
 * The name shown for a user id. Never the email: public and password shares
 * are listed to every signed-in user, and an address is not theirs to see.
 */
export const personName = (row: UserNameRow | undefined, id: number): string => {
  const full = [row?.firstname, row?.lastname].map((p) => (p ?? "").trim()).filter(Boolean).join(" ");
  return full || (row?.name ?? "").trim() || `User ${id}`;
};

/** `created_by` and `updated_by` are float columns: 12 arrives as 12, "12" or 12.0. */
export const userIdOf = (value: unknown): number | null => {
  const id = typeof value === "string" ? Number(value) : value;
  return typeof id === "number" && Number.isFinite(id) && id > 0 ? id : null;
};

export const personRef = (value: unknown, users: Map<number, UserNameRow>): PersonRef | null => {
  const id = userIdOf(value);
  return id === null ? null : { id, name: personName(users.get(id), id) };
};
