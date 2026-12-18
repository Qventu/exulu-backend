/**
 * Model-facing replacement text for auth short-circuit payloads (spec
 * 2026-07-22-tool-credentials-chat-ui §1.2). The model may know WHICH
 * provider/fields the form asks for — never the nonce or submitUrl.
 */
export const credentialScrubText = (provider: string, fieldLabels: string[]): string =>
  `A secure credential form for provider "${provider}"` +
  (fieldLabels.length ? ` (fields: ${fieldLabels.join(", ")})` : "") +
  ` is shown to the user in the chat UI. Never ask for these values in chat.` +
  ` After the user confirms saving, call the tool again.`;

export const SCRUBBED_CREDENTIAL_TEXT =
  "A secure credential form was shown to the user in the chat UI. " +
  "Never ask for credential values in chat. After the user confirms saving, call the tool again.";

/**
 * A typed output (a Sidekick tool's list, say) that also carries a Connect address: the
 * model keeps the output, minus the address. A bare `{ result, oauth }` is not typed and is
 * replaced by the scrub text instead.
 */
export const isTypedOutputWithConnect = (output: unknown): output is Record<string, unknown> & { oauth: unknown } =>
  !!output && typeof output === "object" && typeof (output as any).type === "string" && !!(output as any).oauth?.authorizationUrl;

/**
 * The output without its Connect address, or null when the rest still contains the address
 * (repeated in a text field, say): the caller then falls back to the fixed scrub text.
 */
export const withoutConnectAddress = (output: Record<string, unknown>): Record<string, unknown> | null => {
  const { oauth, ...rest } = output;
  const address = (oauth as { authorizationUrl?: unknown } | undefined)?.authorizationUrl;
  if (typeof address === "string" && address && JSON.stringify(rest).includes(address)) return null;
  return rest;
};

export const SCRUBBED_OAUTH_TEXT =
  "Authorization is required. A Connect button was shown to the user in the chat UI. " +
  "Do not relay any URL in chat. After the user confirms connecting, call the tool again.";
