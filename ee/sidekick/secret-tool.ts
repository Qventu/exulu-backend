/**
 * sidekick_request_secret: asks the person for an API key on a secure card.
 * The card posts the key straight to POST /sidekick/secret (secret-store.ts);
 * this tool's input and output never carry it, so the model only learns the
 * name of the variable that was stored.
 */
import { z } from "zod";

import type { User } from "@EXULU_TYPES/models/user";
import { ExuluTool } from "@SRC/exulu/tool";
import { postgresClient } from "@SRC/postgres/client";
import { WEB_SEARCH_PROVIDERS, type WebSearchProviderId } from "@SRC/templates/tools/web-search/types";

import {
  canReadVariables,
  canWriteVariables,
  readSecretReceipt,
  SIDEKICK_SECRET_TOOL_NAME,
} from "./secret-store";

export type SidekickSecretOutput =
  | { type: "sidekick_secret_stored"; stored: true; variable: string; provider?: WebSearchProviderId; result: string }
  | { type: "sidekick_secret_not_stored"; stored: false; result: string }
  | { type: "sidekick_no_access"; result: string };

const NO_ACCESS =
  "You cannot store keys on this instance. A person whose role may manage variables, or a super admin, can do this in their own Sidekick chat.";

// No field here can carry a secret.
const inputSchema = z.object({
  purpose: z.string().max(300).describe("One sentence: what the key is for, shown to the person on the card."),
  suggested_name: z.string().max(100).describe("A name for the variable, letters, digits and underscores, for example TAVILY_API_KEY."),
  provider_choices: z
    .array(z.enum(WEB_SEARCH_PROVIDERS))
    .max(WEB_SEARCH_PROVIDERS.length)
    .optional()
    .describe("Web search providers the person may choose between; leave out when the key is not for web search."),
  existing_variable_ok: z
    .boolean()
    .optional()
    .describe("True when the person may pick a variable that is already stored instead of typing a new key."),
});

/** Whether this user can answer the card at all; the same answer before and after the call is answered. */
const mayAnswerCard = (user: User | undefined, input: unknown): boolean =>
  canWriteVariables(user) ||
  (canReadVariables(user) && (input as { existing_variable_ok?: unknown } | undefined)?.existing_variable_ok === true);

export const createSidekickSecretTool = (deps: { user?: User; readReceipt?: typeof readSecretReceipt }): ExuluTool => {
  const readReceipt = deps.readReceipt ?? readSecretReceipt;
  return new ExuluTool({
    id: SIDEKICK_SECRET_TOOL_NAME,
    name: SIDEKICK_SECRET_TOOL_NAME,
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    // Per call, from the user's rights and the input only: a user who cannot
    // answer the card gets no card, and an answered call keeps its answer
    // (approval-revalidation.ts). With needsApprovalFn the converter never
    // applies "Allow for this chat".
    needsApprovalFn: async (input) => mayAnswerCard(deps.user, input),
    alwaysAskWhen: () => true,
    description:
      "Ask the person for an API key on a secure card. The person types the key into the card, never into the chat, and it is stored as an encrypted variable; you only learn the variable's name. Never ask for a key in a chat message and never repeat one. Use it when a key is needed, for example to set up web search.",
    inputSchema,
    execute: async (params: any, options?: any): Promise<SidekickSecretOutput> => {
      if (!mayAnswerCard(deps.user, params)) return { type: "sidekick_no_access", result: NO_ACCESS };
      const toolCallId = options?.toolCallId;
      const sessionID = params?.sessionID;
      const receipt =
        typeof toolCallId === "string" && typeof sessionID === "string"
          ? await readReceipt((await postgresClient()).db, sessionID, toolCallId)
          : undefined;
      if (!receipt) {
        return {
          type: "sidekick_secret_not_stored",
          stored: false,
          result: "The card was approved but no key was stored. Ask the person to try again.",
        };
      }
      return {
        type: "sidekick_secret_stored",
        stored: true,
        variable: receipt.variable,
        ...(receipt.provider ? { provider: receipt.provider } : {}),
        result:
          `The key was stored as the variable "${receipt.variable}".` + (receipt.provider ? ` Provider: ${receipt.provider}.` : ""),
      };
    },
  });
};
