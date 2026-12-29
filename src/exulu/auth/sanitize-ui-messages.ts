import type { UIMessage } from "ai";
import { SCREENSHOT_TOOL_NAME } from "@SRC/skills/artifact-ui";
import { isTypedOutputWithConnect, SCRUBBED_CREDENTIAL_TEXT, SCRUBBED_OAUTH_TEXT, withoutConnectAddress } from "./scrub-text";

/**
 * History-replay scrub (spec 2026-07-22-tool-credentials-chat-ui §1.2
 * piece 2): auth short-circuit payloads persisted in earlier turns must
 * never reach the model again. Applied to the COPY handed to
 * convertToModelMessages — the stored/UI messages keep the raw payload.
 * Pure and non-mutating; untouched messages keep their references.
 */
export const sanitizeAuthPayloadsInUiMessages = (messages: UIMessage[]): UIMessage[] =>
  messages.map((message) => {
    if (message.role !== "assistant" || !Array.isArray((message as any).parts)) {
      return message;
    }
    let changed = false;
    const parts = (message as any).parts.map((part: any) => {
      const output = part?.output;
      if (output && typeof output === "object" && output.credentialRequest) {
        changed = true;
        return { ...part, output: { result: SCRUBBED_CREDENTIAL_TEXT } };
      }
      if (isTypedOutputWithConnect(output)) {
        changed = true;
        return { ...part, output: withoutConnectAddress(output) ?? { result: SCRUBBED_OAUTH_TEXT } };
      }
      if (output && typeof output === "object" && output.oauth?.authorizationUrl) {
        changed = true;
        return { ...part, output: { result: SCRUBBED_OAUTH_TEXT } };
      }
      // History can be replayed after the screenshot tool has been disabled,
      // in which case the SDK cannot call its toModelOutput.
      if (
        part?.type === `tool-${SCREENSHOT_TOOL_NAME}` ||
        (part?.type === "dynamic-tool" && part.toolName === SCREENSHOT_TOOL_NAME)
      ) {
        let preview = output;
        if (typeof output === "string") {
          try { preview = JSON.parse(output); } catch { return part; }
        }
        if (preview?.thumbnail) {
          changed = true;
          return { ...part, output: { result: preview.result } };
        }
      }
      return part;
    });
    return changed ? ({ ...message, parts } as UIMessage) : message;
  });
