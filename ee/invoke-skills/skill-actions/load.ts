import { join } from "node:path";
import { getS3ObjectBytesWithInfo, headS3ObjectExact } from "@SRC/uppy";
import type { ExuluConfig } from "@SRC/exulu/app";
import { ACTIONS_FILE, ACTIONS_MAX_BYTES, parseActionsYaml, type SkillAction } from "./schema";

export type LoadedSkillActions = {
  bySkill: Record<string, { skillDir: string; actions: Record<string, SkillAction> }>;
  problems: Array<{ skill: string; error: string }>;
};

/**
 * A skill's action declaration as parsed from the bytes the platform downloaded
 * from skill storage. "none" = the skill version ships no actions.yaml.
 */
export type ActionsDeclaration =
  | { kind: "none" }
  | { kind: "ok"; actions: Record<string, SkillAction> }
  | { kind: "problem"; error: string };

/**
 * One skill's pinned declaration, kept on the cached session sandbox. It is set
 * only when the skill's files are (re)downloaded and never re-read from the
 * session directory, so a file the agent writes at skills/<name>/actions.yaml
 * has no effect on which actions exist or what they read.
 */
export type PinnedSkillActions = {
  skillId: string;
  name: string;
  version: number;
  declaration: ActionsDeclaration;
};

/** Parses the downloaded actions.yaml bytes (undefined = the skill has none). Never throws. */
export const declarationFromBytes = (bytes: Buffer | undefined): ActionsDeclaration => {
  if (bytes === undefined) return { kind: "none" };
  try {
    if (bytes.length > ACTIONS_MAX_BYTES) {
      return { kind: "problem", error: `${ACTIONS_FILE} exceeds ${ACTIONS_MAX_BYTES} bytes` };
    }
    const parsed = parseActionsYaml(bytes.toString("utf8"));
    return parsed.ok ? { kind: "ok", actions: parsed.actions } : { kind: "problem", error: parsed.error };
  } catch (err) {
    return {
      kind: "problem",
      error: `${ACTIONS_FILE} could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
};

const isPlainName = (name: unknown): name is string =>
  typeof name === "string" &&
  name !== "" &&
  name !== "." &&
  name !== ".." &&
  !name.includes("/") &&
  !name.includes("\\") &&
  !name.includes("\0") &&
  !name.includes("..");

/**
 * The actions of this turn's enabled skills, from the pinned declarations only
 * (never from disk). A skill contributes only when its pin matches its current
 * id, name and version; anything else (not downloaded on this sandbox, a sync
 * that failed, a renamed skill) contributes nothing. A skill without an
 * actions.yaml contributes nothing and no problem, whatever its name.
 */
export const loadSkillActions = (
  sessionDir: string,
  skills: Array<{ id: string; name: string; current_version: number }>,
  pinned: ReadonlyMap<string, PinnedSkillActions>,
): LoadedSkillActions => {
  const result: LoadedSkillActions = { bySkill: {}, problems: [] };
  for (const skill of skills) {
    const pin = pinned.get(skill.id);
    if (!pin || pin.version !== skill.current_version || pin.name !== skill.name) continue;
    const { declaration } = pin;
    if (declaration.kind === "none") continue;
    if (!isPlainName(skill.name)) {
      result.problems.push({
        skill: String(skill.name),
        error: "the skill's name contains a path separator or \"..\", so it cannot declare actions",
      });
      continue;
    }
    if (declaration.kind === "problem") {
      result.problems.push({ skill: skill.name, error: declaration.error });
      continue;
    }
    result.bySkill[skill.name] = { skillDir: join(sessionDir, "skills", skill.name), actions: declaration.actions };
  }
  return result;
};

export const describeActions = (loaded: LoadedSkillActions): string => {
  const lines: string[] = [];
  for (const [skill, { actions }] of Object.entries(loaded.bySkill)) {
    for (const [actionName, action] of Object.entries(actions)) {
      const kind =
        action.kind === "request"
          ? ` (a request to another system; ${action.request.changesData ? "changes data, so the person is asked first" : "changes nothing"})`
          : "";
      lines.push(`${skill} / ${actionName} — ${action.description}${kind}`);
      for (const [inputName, input] of Object.entries(action.inputs)) {
        let qualifiers = input.type;
        if (input.type === "item" || input.type === "items") qualifiers += `, context ${input.context}`;
        if (input.type === "text" && !input.required) qualifiers += ", optional";
        lines.push(`  ${inputName} (${qualifiers})${input.description ? ` — ${input.description}` : ""}`);
      }
    }
  }
  for (const p of loaded.problems) lines.push(`skill "${p.skill}": actions.yaml ignored — ${p.error}`);
  return lines.join("\n");
};

export type RequestAction = Extract<SkillAction, { kind: "request" }>;

/** What the request sender needs of the skill row. */
export type RequestSkillRef = { id: string; name: string; version: number; request_approvals?: unknown };

/** Request actions by skill name, read from storage (never from a sandbox copy). */
export type LoadedRequestActions = Record<string, { skill: RequestSkillRef; actions: Record<string, RequestAction> }>;

/**
 * Reads skill files by their key relative to the storage's general prefix
 * (`skills/<id>/v<N>/<path>`). `head` answers null for a missing object.
 */
export type SkillFileStore = {
  head: (key: string) => Promise<{ etag: string | null } | null>;
  get: (key: string) => Promise<{ bytes: Buffer; etag: string | null }>;
};

const generalPrefix = (config: ExuluConfig): string =>
  config.fileUploads?.s3prefix ? `${String(config.fileUploads.s3prefix).replace(/\/+$/, "")}/` : "";

export const s3SkillFileStore = (config: ExuluConfig): SkillFileStore => ({
  head: (key) => headS3ObjectExact(generalPrefix(config) + key, config),
  get: (key) => getS3ObjectBytesWithInfo(generalPrefix(config) + key, config),
});

/**
 * Parsed declarations by skill id + version, each with the ETag of the object it
 * was parsed from. A file changed in place within the same version gets a new
 * ETag, so it is read again; storage that gives no ETag is never cached.
 */
const declarationCache = new Map<string, { etag: string; declaration: ActionsDeclaration }>();

export const __clearRequestDeclarationCache = (): void => declarationCache.clear();

const readDeclaration = async (store: SkillFileStore, skillId: string, version: number): Promise<ActionsDeclaration> => {
  const key = `skills/${skillId}/v${version}/${ACTIONS_FILE}`;
  const cacheKey = `${skillId}:${version}`;
  const head = await store.head(key);
  if (!head) {
    declarationCache.delete(cacheKey);
    return { kind: "none" };
  }
  const cached = declarationCache.get(cacheKey);
  if (cached && head.etag !== null && cached.etag === head.etag) return cached.declaration;
  const { bytes, etag } = await store.get(key);
  const declaration = declarationFromBytes(bytes);
  if (etag !== null) declarationCache.set(cacheKey, { etag, declaration });
  else declarationCache.delete(cacheKey);
  return declaration;
};

/**
 * The request actions of the given skills, from the actions.yaml of each skill's
 * current version in storage: the same bytes the sandbox download pins, read
 * without a sandbox. Script actions are left out (they keep coming from the
 * sandbox's pinned declaration). A skill whose file is missing, broken or cannot
 * be read contributes nothing; the others still load.
 */
export const loadRequestActions = async (
  skills: Array<{ id: string; name: string; current_version?: number | null; request_approvals?: unknown }>,
  store: SkillFileStore,
): Promise<LoadedRequestActions> => {
  const out: LoadedRequestActions = {};
  for (const skill of skills) {
    // Same fallback as the sandbox download (create-sandbox downloadSkill).
    const version = skill.current_version || 1;
    let declaration: ActionsDeclaration;
    try {
      declaration = await readDeclaration(store, skill.id, version);
    } catch (err) {
      console.error(
        `[SKILLS] Could not read ${ACTIONS_FILE} of skill "${skill.name}" v${version}:`,
        err instanceof Error ? err.message : String(err),
      );
      continue;
    }
    if (declaration.kind === "problem") {
      console.warn(`[SKILLS] ${ACTIONS_FILE} of skill "${skill.name}" v${version} ignored: ${declaration.error}`);
      continue;
    }
    if (declaration.kind !== "ok") continue;
    const actions: Record<string, RequestAction> = {};
    for (const [name, action] of Object.entries(declaration.actions)) {
      if (action.kind === "request") actions[name] = action;
    }
    if (Object.keys(actions).length === 0) continue;
    out[skill.name] = {
      skill: { id: skill.id, name: skill.name, version, request_approvals: skill.request_approvals },
      actions,
    };
  }
  return out;
};

/**
 * One turn's request actions, or none: no skills, the tool switched off for the
 * turn, or no file storage configured. Never throws.
 */
export const loadTurnRequestActions = async (
  skills: Array<{ id: string; name: string; current_version?: number | null; request_approvals?: unknown }> | undefined,
  config: ExuluConfig | undefined,
  toolDisabled: boolean,
): Promise<LoadedRequestActions> => {
  if (!skills?.length || toolDisabled || !config?.fileUploads) return {};
  try {
    return await loadRequestActions(skills, s3SkillFileStore(config));
  } catch (err) {
    console.error("[SKILLS] Could not load request actions:", err instanceof Error ? err.message : String(err));
    return {};
  }
};
