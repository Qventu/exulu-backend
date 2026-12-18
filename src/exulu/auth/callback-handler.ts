import type { Request, Response } from "express";
import { authRegistry } from "./registry";
import { decryptOauthState, exchangeCodeForTokens, type OauthTokenRecord } from "./flow";
import { credentialStore } from "./credential-store";
import { postgresClient } from "@SRC/postgres/client";
import { connectorIdOf } from "@EE/connectors/types";
import { connectorStore } from "@EE/connectors/store";
import { completeSignIn } from "@EE/connectors/sign-in";

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const renderResultPage = ({ success, message }: { success: boolean; message: string }) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${success ? "Connected" : "Authorization failed"}</title>
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: #f6f7f9; color: #1a1a2e; }
      main { background: #fff; border-radius: 12px; padding: 40px 48px; box-shadow: 0 4px 24px rgba(0,0,0,0.08); text-align: center; max-width: 420px; }
      .icon { font-size: 40px; }
      h1 { font-size: 20px; margin: 16px 0 8px; }
      p { font-size: 14px; line-height: 1.5; color: #555; margin: 0; }
    </style>
  </head>
  <body>
    <main>
      <div class="icon">${success ? "✓" : "✕"}</div>
      <h1>${success ? "Connected" : "Authorization failed"}</h1>
      <p>${escapeHtml(message)}</p>
    </main>
  </body>
</html>`;

/**
 * Generic OAuth callback for oauth-enabled ExuluTools. Intentionally has no
 * auth middleware: the user arrives here from the provider's redirect, and
 * their identity comes from the encrypted state parameter instead.
 */
export const handleOauthCallback = async (req: Request, res: Response) => {
  const send = (status: number, success: boolean, message: string) =>
    res.status(status).type("html").send(renderResultPage({ success, message }));

  const { code, state, error, error_description } = req.query;

  if (error) {
    const reason =
      typeof error_description === "string"
        ? error_description
        : typeof error === "string"
          ? error
          : "unknown error";
    return send(
      400,
      false,
      `The provider rejected the authorization: ${reason}. Return to your chat and run the tool again to retry.`,
    );
  }
  if (typeof code !== "string" || typeof state !== "string") {
    return send(
      400,
      false,
      "Missing code or state parameter. Return to your chat and run the tool again to get a fresh link.",
    );
  }

  let parsed;
  try {
    parsed = decryptOauthState(state);
  } catch {
    return send(
      400,
      false,
      "This authorization link is invalid or has expired. Return to your chat and run the tool again to get a fresh link.",
    );
  }

  const connectorId = connectorIdOf(parsed.provider);
  if (connectorId) {
    try {
      const { db } = await postgresClient();
      const connector = await connectorStore.get(db, connectorId);
      if (!connector) {
        return send(404, false, "This connector no longer exists.");
      }
      await completeSignIn(db, connector.id, { code, codeVerifier: parsed.codeVerifier, userId: parsed.userId });
    } catch (caught) {
      // The kind of the failure and its message (status and OAuth code only), never a response body.
      console.error(
        "[EXULU] Connector sign-in failed:",
        caught instanceof Error ? `${caught.name}: ${caught.message}` : "error",
      );
      return send(
        502,
        false,
        "Could not complete the sign-in with the provider. Return to your chat and try again.",
      );
    }
    return send(200, true, "You can close this tab and return to your chat.");
  }

  const config = authRegistry.getByProvider(parsed.provider);
  if (!config) {
    return send(
      404,
      false,
      `No OAuth configuration is registered for provider "${parsed.provider}".`,
    );
  }
  if (config.authType !== "oauth") {
    return send(
      500,
      false,
      `Provider "${parsed.provider}" is not configured for OAuth. This callback only handles OAuth flows.`,
    );
  }

  try {
    const record: OauthTokenRecord = await exchangeCodeForTokens({
      config,
      code,
      codeVerifier: parsed.codeVerifier,
    });
    await credentialStore.upsert({
      provider: parsed.provider,
      userId: parsed.userId,
      authType: "oauth",
      data: {
        accessToken: record.accessToken,
        refreshToken: record.refreshToken ?? null,
        tokenType: record.tokenType ?? null,
        scopes: record.scopes ?? null,
        expiresAt: record.expiresAt ? record.expiresAt.toISOString() : null,
      },
    });
  } catch (caught) {
    console.error("[EXULU] OAuth code exchange failed:", caught);
    return send(
      502,
      false,
      "Could not complete the authorization with the provider. Return to your chat and run the tool again to retry.",
    );
  }

  return send(200, true, "You can close this tab and return to your chat.");
};
