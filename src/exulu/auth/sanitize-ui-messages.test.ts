import type { UIMessage } from "ai";
import { sanitizeAuthPayloadsInUiMessages } from "./sanitize-ui-messages";
import { SCRUBBED_CREDENTIAL_TEXT, SCRUBBED_OAUTH_TEXT } from "./scrub-text";

const credentialPart = {
  type: "dynamic-tool",
  toolName: "moco_list_activities",
  toolCallId: "c1",
  state: "output-available",
  input: {},
  output: {
    credentialRequest: {
      provider: "moco",
      fields: [],
      submitUrl: "http://localhost:9001/credentials/submit",
      nonce: "SECRET_NONCE",
    },
    result: null,
  },
};

const messages = (parts: any[]): UIMessage[] =>
  [{ id: "m1", role: "assistant", parts }] as unknown as UIMessage[];

describe("sanitizeAuthPayloadsInUiMessages", () => {
  it.each([
    { type: "tool-sidekick_artifact_screenshot" },
    { type: "dynamic-tool", toolName: "sidekick_artifact_screenshot" },
  ])("keeps thumbnails in the UI only, even without the tool ($type)", (part) => {
    const input = messages([{ ...part, output: { result: "Captured", thumbnail: "jpeg" } }]);
    const out = sanitizeAuthPayloadsInUiMessages(input);
    expect((out[0] as any).parts[0].output).toEqual({ result: "Captured" });
    expect((input[0] as any).parts[0].output.thumbnail).toBe("jpeg");
    const encoded = messages([{ ...part, output: JSON.stringify({ result: "Captured", thumbnail: "jpeg" }) }]);
    expect(sanitizeAuthPayloadsInUiMessages(encoded)).toEqual(out);
  });

  it("replaces credentialRequest outputs with scrub text, without mutating the input", () => {
    const input = messages([credentialPart]);
    const out = sanitizeAuthPayloadsInUiMessages(input);
    expect((out[0] as any).parts[0].output).toEqual({ result: SCRUBBED_CREDENTIAL_TEXT });
    // Original untouched — the UI/persistence copy keeps the payload.
    expect((input[0] as any).parts[0].output.credentialRequest.nonce).toBe("SECRET_NONCE");
    expect(JSON.stringify(out)).not.toContain("SECRET_NONCE");
  });

  it("replaces oauth outputs with scrub text", () => {
    const oauthPart = {
      ...credentialPart,
      output: { result: "auth at https://x", oauth: { authorizationUrl: "https://x/auth" } },
    };
    const out = sanitizeAuthPayloadsInUiMessages(messages([oauthPart]));
    expect((out[0] as any).parts[0].output).toEqual({ result: SCRUBBED_OAUTH_TEXT });
  });

  it("keeps a typed list that carries a Connect address and removes only the address", () => {
    const part = {
      ...credentialPart,
      output: { type: "sidekick_connector_tools", tools: [{ name: "find", fingerprint: "fp-1" }], oauth: { authorizationUrl: "https://x/auth" } },
    };
    const input = messages([part]);
    const out = sanitizeAuthPayloadsInUiMessages(input);
    expect((out[0] as any).parts[0].output).toEqual({ type: "sidekick_connector_tools", tools: [{ name: "find", fingerprint: "fp-1" }] });
    expect(JSON.stringify(out)).not.toContain("https://x/auth");
    expect((input[0] as any).parts[0].output.oauth).toBeDefined();
  });

  it("falls back to the scrub text when the address is repeated elsewhere in a typed output", () => {
    const part = {
      ...credentialPart,
      output: { type: "x_tools", result: "open https://x/auth now", oauth: { authorizationUrl: "https://x/auth" } },
    };
    const out = sanitizeAuthPayloadsInUiMessages(messages([part]));
    expect((out[0] as any).parts[0].output).toEqual({ result: SCRUBBED_OAUTH_TEXT });
  });

  it("leaves normal tool outputs and non-assistant messages alone (same references)", () => {
    const normalPart = { ...credentialPart, output: { result: "[]" } };
    const userMessage = { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] };
    const input = [
      { id: "m1", role: "assistant", parts: [normalPart] },
      userMessage,
    ] as unknown as UIMessage[];
    const out = sanitizeAuthPayloadsInUiMessages(input);
    expect(out[0]).toBe(input[0]);
    expect(out[1]).toBe(input[1]);
  });
});
