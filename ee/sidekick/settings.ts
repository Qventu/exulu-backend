/**
 * The Sidekick's stored settings: one platform_configurations row holding the
 * web search (provider and the NAME of the vault variable with its key) and the
 * model a new session preselects. Same read/merge/upsert pattern as
 * src/exulu/transcripts-settings.ts. There is no env layer: stored value, then
 * the code-level config (config.sidekick), then nothing.
 *
 * Reads never throw: they sit on every Sidekick lookup, where a database
 * hiccup must degrade to the code-level values.
 */
import type { ExuluConfig } from "@SRC/exulu/app/index";
import { postgresClient } from "@SRC/postgres/client";
import { isWebSearchProviderId, type WebSearchProviderId } from "@SRC/templates/tools/web-search";

export const SIDEKICK_SETTINGS_KEY = "sidekick_settings";

export type SidekickWebSearch = { provider: WebSearchProviderId; variable: string };
export type SidekickSettings = { webSearch?: SidekickWebSearch | null; recommendedModel?: string | null };
export type ResolvedSidekickSettings = {
  webSearch: SidekickWebSearch | null;
  webSearchSource: "database" | "code" | "none";
  recommendedModel: string | null;
  recommendedModelSource: "database" | "code" | "none";
};

/** Keeps the valid parts of a stored value; `config_value` arrives parsed or as a string. */
export const parseSidekickSettings = (configValue: unknown): SidekickSettings => {
  let value = configValue;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const out: SidekickSettings = {};
  const ws = raw.webSearch as Record<string, unknown> | null | undefined;
  if (ws && typeof ws === "object" && isWebSearchProviderId(ws.provider) && typeof ws.variable === "string") {
    const variable = ws.variable.trim();
    if (variable) out.webSearch = { provider: ws.provider, variable };
  }
  if (typeof raw.recommendedModel === "string" && raw.recommendedModel.trim()) {
    out.recommendedModel = raw.recommendedModel.trim();
  }
  return out;
};

const readRow = async () => {
  const { db } = await postgresClient();
  return db.from("platform_configurations").where({ config_key: SIDEKICK_SETTINGS_KEY }).first();
};

export const getSidekickSettings = async (): Promise<SidekickSettings> => {
  try {
    const row = await readRow();
    return parseSidekickSettings(row?.config_value);
  } catch (err) {
    console.warn("[EXULU] Could not read the Sidekick settings:", (err as Error).message);
    return {};
  }
};

/** Merges the patch onto what is stored; a null clears that part back to the code default. */
export const saveSidekickSettings = async (patch: SidekickSettings): Promise<SidekickSettings> => {
  const current = parseSidekickSettings((await readRow())?.config_value);
  const next: SidekickSettings = { ...current };
  if (patch.webSearch === null) delete next.webSearch;
  else if (patch.webSearch !== undefined) next.webSearch = patch.webSearch;
  if (patch.recommendedModel === null) delete next.recommendedModel;
  else if (patch.recommendedModel !== undefined) next.recommendedModel = patch.recommendedModel;
  const saved = parseSidekickSettings(next);
  const value = JSON.stringify(saved);
  const { db } = await postgresClient();
  await db
    .from("platform_configurations")
    .insert({
      config_key: SIDEKICK_SETTINGS_KEY,
      config_value: value,
      description: "Settings of the built-in Sidekick",
      rights_mode: "private",
    })
    .onConflict("config_key")
    // Ownership is reset on every write: a row someone else created earlier is not theirs to edit.
    .merge({ config_value: value, rights_mode: "private", created_by: null });
  return saved;
};

/** The code-level web search, as the settings shape: the old config field names a Perplexity key. */
export const codeWebSearch = (config?: ExuluConfig): SidekickWebSearch | null => {
  const variable = config?.sidekick?.internetSearchVariable;
  return variable ? { provider: "perplexity", variable } : null;
};

export const resolveSidekickSettings = async (
  config?: ExuluConfig,
  stored?: SidekickSettings,
): Promise<ResolvedSidekickSettings> => {
  const settings = stored ?? (await getSidekickSettings());
  const codeSearch = codeWebSearch(config);
  const codeModel = config?.sidekick?.recommendedModel || null;
  return {
    webSearch: settings.webSearch ?? codeSearch,
    webSearchSource: settings.webSearch ? "database" : codeSearch ? "code" : "none",
    recommendedModel: settings.recommendedModel ?? codeModel,
    recommendedModelSource: settings.recommendedModel ? "database" : codeModel ? "code" : "none",
  };
};
