/**
 * sidekick_settings_read and sidekick_settings_set: a super admin reads and
 * changes the Sidekick's web search and recommended model in its own chat.
 * The settings live in one stored row (settings.ts). Neither tool ever sees a
 * variable's value: web search names a variable, the key stays in the vault.
 */
import { z } from "zod";

import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluConfig } from "@SRC/exulu/app/index";
import { ExuluTool } from "@SRC/exulu/tool";
import { runGraphqlAs } from "@SRC/graphql/in-process";
import { getWebSearchProvider, WEB_SEARCH_PROVIDERS, type WebSearchProviderId } from "@SRC/templates/tools/web-search";

import { opError, opNoAccess, fromGraphqlErrors } from "./op-output";
import { canReadVariables } from "./secret-store";
import {
  getSidekickSettings,
  resolveSidekickSettings,
  saveSidekickSettings,
  type ResolvedSidekickSettings,
  type SidekickSettings,
} from "./settings";

export type SidekickSettingsOutput =
  | {
      type: "sidekick_settings";
      web_search: { provider: WebSearchProviderId; variable: string; source: "database" | "code" } | null;
      recommended_model: { id: string; source: "database" | "code" } | null;
      can_change: boolean;
      result: string;
    }
  | {
      type: "sidekick_changed";
      action: "updated";
      resource: { type: "sidekick_settings"; id: "sidekick"; label: "Sidekick" };
      changed: Array<"web_search" | "recommended_model">;
      result: string;
    }
  | { type: "sidekick_no_access"; result: string }
  | { type: "sidekick_error"; result: string };

type Run = typeof runGraphqlAs;

const NO_ACCESS = "Only a super admin can change the Sidekick's settings. Ask a super admin to do this in their Sidekick chat.";
const HIDDEN = "(hidden)";
const MAX_LISTED_MODELS = 10;

// Same documents the frontend sends: GetVariablesLite (with a name filter) and GetLiteLLMCatalog.
const VARIABLE_BY_NAME = `
  query SidekickVariableByName($filters: [FilterVariable]) {
    variablesPagination(page: 1, limit: 1, filters: $filters) {
      items { id name }
    }
  }
`;
const MODEL_CATALOG = `
  query SidekickModelCatalog {
    litellmCatalog { model_name active }
  }
`;

const isSuperAdmin = (user?: User): boolean => user?.super_admin === true;

const inputSchema = z.object({
  web_search: z
    .object({
      provider: z.enum(WEB_SEARCH_PROVIDERS).describe("Which search service the key belongs to."),
      variable: z.string().min(1).max(100).describe("The NAME of the stored variable that holds the key, never the key itself."),
    })
    .nullable()
    .optional()
    .describe("Set the web search; null resets it to the instance default."),
  recommended_model: z
    .string()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe("The model new Sidekick chats start with; null resets it to the instance default."),
});
type SetInput = z.infer<typeof inputSchema>;

export type SidekickSettingsDeps = {
  user?: User;
  config?: ExuluConfig;
  run?: Run;
  load?: (config?: ExuluConfig) => Promise<ResolvedSidekickSettings>;
  save?: (patch: SidekickSettings) => Promise<SidekickSettings>;
};

const defaultLoad = async (config?: ExuluConfig) => resolveSidekickSettings(config, await getSidekickSettings());

export const createSidekickSettingsTools = (deps: SidekickSettingsDeps): ExuluTool[] => {
  const run = deps.run ?? runGraphqlAs;
  const load = deps.load ?? defaultLoad;
  const save = deps.save ?? saveSidekickSettings;
  const user = deps.user;

  const readTool = new ExuluTool({
    id: "sidekick_settings_read",
    name: "sidekick_settings_read",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: false,
    description:
      "Read how web search and the recommended model are set up for the Sidekick, and whether the person you are talking to may change them. Use it before changing a setting, or when asked how web search is set up.",
    inputSchema: z.object({}),
    execute: async (): Promise<SidekickSettingsOutput> => {
      let settings: ResolvedSidekickSettings;
      try {
        settings = await load(deps.config);
      } catch {
        return opError("The settings could not be read. Try again in a moment.");
      }
      const showVariable = canReadVariables(user);
      const webSearch =
        settings.webSearch && settings.webSearchSource !== "none"
          ? {
              provider: settings.webSearch.provider,
              variable: showVariable ? settings.webSearch.variable : HIDDEN,
              source: settings.webSearchSource as "database" | "code",
            }
          : null;
      const model =
        settings.recommendedModel && settings.recommendedModelSource !== "none"
          ? { id: settings.recommendedModel, source: settings.recommendedModelSource as "database" | "code" }
          : null;
      const search = webSearch
        ? `Web search uses ${getWebSearchProvider(webSearch.provider).label}${showVariable ? ` with the key variable "${webSearch.variable}"` : ""}.`
        : "Web search is not set up.";
      const rec = model ? `The recommended model is ${model.id}.` : "No recommended model is set.";
      const can = isSuperAdmin(user) ? "You can change these settings." : "Only a super admin can change these settings.";
      return { type: "sidekick_settings", web_search: webSearch, recommended_model: model, can_change: isSuperAdmin(user), result: `${search} ${rec} ${can}` };
    },
  });

  /** The variable exists for this user (looked up as them, by exact name). */
  const variableExists = async (name: string): Promise<boolean | SidekickSettingsOutput> => {
    const out = await run(user as User, VARIABLE_BY_NAME, { filters: [{ name: { eq: name } }] });
    if (out.errors?.length) return fromGraphqlErrors(out.errors) as SidekickSettingsOutput;
    const items = (out.data?.variablesPagination as { items?: Array<{ name?: string }> } | undefined)?.items ?? [];
    return items.some((item) => item.name === name);
  };

  /** Valid model ids, or null when the instance has no model list to check against. */
  const modelIds = async (): Promise<string[] | null> => {
    try {
      const out = await run(user as User, MODEL_CATALOG);
      if (out.errors?.length) return null;
      const list = (out.data?.litellmCatalog as Array<{ model_name?: string }> | undefined) ?? [];
      const ids = list.map((m) => m.model_name).filter((n): n is string => typeof n === "string" && n.length > 0);
      return ids.length ? ids : null;
    } catch {
      return null;
    }
  };

  const setTool = new ExuluTool({
    id: "sidekick_settings_set",
    name: "sidekick_settings_set",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    // Per call, from the user's rights alone: a super admin always gets a card
    // (needsApprovalFn is never skipped by "Allow for this chat"), anyone else
    // gets none. The answer cannot change between the request and the
    // re-validation of the answered call (approval-revalidation.ts).
    needsApprovalFn: async () => isSuperAdmin(user),
    alwaysAskWhen: () => true,
    description:
      "Change how web search and the recommended model are set up for the Sidekick. Only a super admin may do this, and every change is confirmed on a card. For web search give the provider and the NAME of an existing variable that holds the key (ask for the key first with sidekick_request_secret); never write a key yourself. A null value resets that part to the instance default. Leave a field out to keep it as it is.",
    inputSchema,
    execute: async (params: SetInput): Promise<SidekickSettingsOutput> => {
      if (!isSuperAdmin(user)) return opNoAccess(NO_ACCESS) as SidekickSettingsOutput;
      const patch: SidekickSettings = {};
      const changed: Array<"web_search" | "recommended_model"> = [];
      const sentences: string[] = [];
      let unchecked = false;

      if (params?.web_search !== undefined) {
        changed.push("web_search");
        if (params.web_search === null) {
          patch.webSearch = null;
          sentences.push("Web search was reset to the instance default.");
        } else {
          const { provider, variable } = params.web_search;
          const exists = await variableExists(variable);
          if (typeof exists === "object") return exists;
          if (!exists) {
            return opError(
              `There is no variable named "${variable}". Ask the person for the key first with sidekick_request_secret, then set the web search with the name it returns. Nothing was changed.`,
            );
          }
          patch.webSearch = { provider, variable };
          sentences.push(`Web search now uses ${getWebSearchProvider(provider).label} with the key variable "${variable}".`);
        }
      }

      if (params?.recommended_model !== undefined) {
        changed.push("recommended_model");
        if (params.recommended_model === null) {
          patch.recommendedModel = null;
          sentences.push("The recommended model was reset to the instance default.");
        } else {
          const id = params.recommended_model;
          const valid = await modelIds();
          if (valid && !valid.includes(id)) {
            return opError(
              `"${id}" is not in this instance's model list. Valid models include: ${valid.slice(0, MAX_LISTED_MODELS).join(", ")}${valid.length > MAX_LISTED_MODELS ? ", and more" : ""}. Nothing was changed.`,
            );
          }
          unchecked = !valid;
          patch.recommendedModel = id;
          sentences.push(`The recommended model is now ${id}; it applies to new Sidekick chats after a reload.`);
        }
      }

      if (changed.length === 0) {
        return opError("Nothing to change. Give a web search, a recommended model, or null to reset one of them.");
      }
      try {
        await save(patch);
      } catch {
        return opError("The settings could not be saved. Nothing was changed; try again in a moment.");
      }
      if (unchecked) sentences.push("The model could not be checked against a model list on this instance, so check that it works.");
      return {
        type: "sidekick_changed",
        action: "updated",
        resource: { type: "sidekick_settings", id: "sidekick", label: "Sidekick" },
        changed,
        result: ["The Sidekick's settings were saved.", ...sentences].join(" "),
      };
    },
  });

  return [readTool, setTool];
};
