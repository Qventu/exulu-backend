import { sanitizeToolName } from "@SRC/utils/sanitize-tool-name";

const READ_WEB_PAGE_KEY = sanitizeToolName("Read Web Page");

export const NEW_ADDRESS_REFUSAL =
  "Not opened: this address was not written by the person and no web search returned it, and nobody can be asked to allow it here. Use an address exactly as the person wrote it or as a web search returned it, or tell the person which address you would need.";

type SdkTool = {
  needsApproval?: unknown;
  execute?: (input: unknown, options: any) => AsyncGenerator<unknown, unknown, unknown>;
};

/**
 * For a turn in which nobody can answer an approval card (a channel message, the
 * non-streaming API, an agent called as a tool): the page reader answers a new
 * address with a refusal the model can act on, instead of an approval request
 * that ends the turn without a word. Known addresses and runs that pre-approved
 * the tool are read as usual.
 */
export const refuseNewAddressesWithoutAsking = <T extends Record<string, unknown>>(tools: T): T => {
  const reader = tools[READ_WEB_PAGE_KEY] as SdkTool | undefined;
  if (!reader || typeof reader.needsApproval !== "function" || typeof reader.execute !== "function") return tools;
  const ask = reader.needsApproval as (input: unknown, options: { toolCallId: string; messages: unknown[] }) => Promise<boolean>;
  const execute = reader.execute;
  const wrapped: SdkTool = {
    ...reader,
    needsApproval: false,
    async *execute(input: unknown, options: any) {
      const isNew = await ask(input, { toolCallId: options?.toolCallId ?? "", messages: options?.messages ?? [] });
      if (isNew) {
        yield { type: "web_page_error", result: NEW_ADDRESS_REFUSAL };
        return;
      }
      yield* execute.call(reader, input, options);
    },
  };
  return { ...tools, [READ_WEB_PAGE_KEY]: wrapped };
};
