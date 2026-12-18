/**
 * The Sidekick's tools to set up a connector (a remote MCP server each person signs in to
 * with their own account): propose it, give its app details, take a snapshot of its tools,
 * review them, test one, remove it. Nothing is contacted before a super admin allowed the
 * address. A secret (client secret, access token) never appears in an input or output: the
 * outputs carry names and states only, and errors are logged by kind.
 */
import { z } from "zod";

import type { User } from "@EXULU_TYPES/models/user";
import { fingerprintTool } from "@EE/connectors/fingerprint";
import { HostNotApprovedError } from "@EE/connectors/guarded";
import { briefList, type BriefTool } from "@EE/connectors/review-list";
import { SHOWN_DESCRIPTION_CHARS } from "@EE/connectors/shown-form";
import { createMcpClient, McpCallError } from "@EE/connectors/mcp-client";
import {
  accessTokenFor,
  authorizationUrlFor,
  discoverSignIn,
  forgetToken,
  registerAutomatically,
} from "@EE/connectors/sign-in";
import { connectorStore, waitsFor } from "@EE/connectors/store";
import {
  CONNECTOR_NAME_PATTERN,
  clientSecretVariableFor,
  type Connector,
  type ConnectorSignIn,
  type ConnectorWaitsFor,
  type PinnedTool,
  type SnapshotTool,
} from "@EE/connectors/types";
import { addApprovedHosts, approverRights, loadApprovedHosts } from "@EE/invoke-skills/skill-actions/approvals";
import { REQUEST_RESULT_DEFAULT_CHARS } from "@EE/invoke-skills/skill-actions/schema";
import {
  CONNECTOR_PROPOSE_TOOL_ID,
  CONNECTOR_REVIEW_TOOL_ID,
  type CardDecision,
  type ConnectorToolChoice,
} from "@SRC/exulu/skills/decisions";
import { ExuluTool } from "@SRC/exulu/tool";
import { postgresClient } from "@SRC/postgres/client";

import { getOauthRedirectUri } from "@SRC/exulu/auth/flow";
import { opError, opNoAccess } from "./op-output";
import { storeVariableSecret } from "./secret-store";

export const CONNECTOR_APP_TOOL_ID = "sidekick_connector_app";
export const CONNECTOR_TOOLS_TOOL_ID = "sidekick_connector_tools";
export const CONNECTOR_TEST_TOOL_ID = "sidekick_connector_test";
export const CONNECTOR_REMOVE_TOOL_ID = "sidekick_connector_remove";

type ConnectorRef = { id: string; name: string; url: string };
export type ConnectorToolState = "new" | "reviewed" | "changed";

export type SidekickConnectorOutput =
  | {
      type: "sidekick_connector_propose";
      connector: ConnectorRef;
      state: "saved_waiting" | "needs_address" | "set_up" | "no_sign_in";
      /** needs_address: the address the sign-in details point to. */
      host?: string;
      /** Once discovery has run: the host the person's browser is sent to for sign-in. Shown, not approved (the platform never calls it). */
      signInHost?: string;
      registration?: "automatic" | "manual" | "failed";
      /** Manual or failed registration: the address to enter when creating the app at the provider. Not a secret. */
      redirectAddress?: string;
      waitsFor: ConnectorWaitsFor[];
      whoCanApprove: string;
      result: string;
    }
  | {
      type: "sidekick_connector_app";
      connector: ConnectorRef;
      /** While the app details are still missing: the address to enter when creating the app. */
      redirectAddress?: string;
      waitsFor: ConnectorWaitsFor[];
      whoCanApprove: string;
      result: string;
    }
  | {
      type: "sidekick_connector_tools";
      connector: ConnectorRef;
      /** One short line per tool (at most 300). The full definitions are shown on the review card, which loads them itself. */
      tools: BriefTool[];
      /** How many tools the snapshot holds. */
      total: number;
      /** live: just read with the person's own account; stored: the list another person saved. */
      source: "live" | "stored";
      storedAt?: string;
      /** Stored list without an own connection: the Connect button. The model never sees the address. */
      oauth?: { authorizationUrl: string };
      waitsFor: ConnectorWaitsFor[];
      whoCanApprove: string;
      result: string;
    }
  | {
      type: "sidekick_connector_review";
      connector: ConnectorRef;
      pinned: Array<{ name: string; choice: ConnectorToolChoice }>;
      waitsFor: ConnectorWaitsFor[];
      whoCanApprove: string;
      result: string;
    }
  | { type: "sidekick_connector_test"; connector: ConnectorRef; tool: string; isError: boolean; truncated: boolean; result: string }
  | { type: "sidekick_connector_remove"; connector: { id: string; name: string }; result: string }
  /** The "Connect" card shape: the person signs in, then the tool is called again. */
  | { result: string; oauth: { authorizationUrl: string } }
  | { type: "sidekick_changed_meanwhile"; result: string }
  | { type: "sidekick_no_access"; result: string }
  | { type: "sidekick_error"; result: string };

export type SidekickConnectorDeps = {
  user?: User;
  getDb?: () => Promise<any>;
};

const NOT_FROM_CARD =
  "This approval did not come from the card, so nothing was saved. Ask again and approve on the card.";
const NOT_FOUND = "No connector with that name was found.";
const NO_USER = "Setting up a connector requires a signed-in person.";
const HOSTS_ONLY = "Only a super admin can do this. Ask a super admin of this instance.";
const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

/** Server-side trace of a failed tool: the tool and the kind of error only, never a message or payload. */
const logFailure = (tool: string, e: unknown): void => {
  console.error(`[SIDEKICK] ${tool} failed: ${e instanceof Error ? e.name : "unknown error"}`);
};

const ref = (c: Connector): ConnectorRef => ({ id: c.id, name: c.name, url: c.url });
const hostOf = (address: string): string | null => {
  try {
    return new URL(address).hostname.toLowerCase();
  } catch {
    return null;
  }
};
/** The host of the sign-in page the browser is sent to, once discovery found it. */
const signInHostOf = (c: Connector): { signInHost?: string } => {
  const host = c.signIn ? hostOf(c.signIn.authorizationEndpoint) : null;
  return host ? { signInHost: host } : {};
};
const sameAddress = (a: string, b: string): boolean => {
  try {
    return new URL(a).toString() === new URL(b).toString();
  } catch {
    return false;
  }
};

const WHO: Record<ConnectorWaitsFor, string> = {
  address: "Allowing the address needs a super admin.",
  app_details: "The app details need a person who may manage keys.",
  first_sign_in: "The first sign-in can be done by anyone who may use the Sidekick.",
  review: "Reviewing the tools needs a super admin.",
};
/** The same steps when the person in this chat can take them: said as the next thing to do, not about someone else. */
const WHO_YOU: Partial<Record<ConnectorWaitsFor, string>> = {
  address: "The person in this chat is a super admin and can allow the address on the card.",
  app_details: "The person in this chat may manage keys and can give the app details now.",
  review:
    "The person in this chat is a super admin and can review the tools right now: call sidekick_connector_review with the connector's name, they get the card in this chat.",
};
/** And when they cannot: say so, so nobody is left looking for a button. */
const WHO_NOT_YOU: Partial<Record<ConnectorWaitsFor, string>> = {
  address: "Allowing the address needs a super admin; the person in this chat is not one.",
  app_details: "The app details need a person who may manage keys; the person in this chat may not.",
  review: "Reviewing the tools needs a super admin; the person in this chat is not one. There is no screen for it: a super admin asks the Sidekick to review the connector and gets the card.",
};
/**
 * Who can take each waiting step, in plain words. With `rights` (the person in this chat) it says
 * whether that person can take the step themselves. Found on a live instance: a super admin was told
 * "a super admin has to review the tools" and asked where to do that.
 */
export const whoCanApprove = (waits: ConnectorWaitsFor[], rights?: { hosts: boolean; keys: boolean }): string => {
  if (waits.length === 0) return "Nothing is waiting.";
  if (!rights) return waits.map((w) => WHO[w]).join(" ");
  const can = (w: ConnectorWaitsFor): boolean => (w === "app_details" ? rights.keys : w === "first_sign_in" ? true : rights.hosts);
  return waits.map((w) => (can(w) ? WHO_YOU[w] : WHO_NOT_YOU[w]) ?? WHO[w]).join(" ");
};

const WAITING_WORDS: Record<ConnectorWaitsFor, string> = {
  address: "the address to be allowed",
  app_details: "the app details",
  first_sign_in: "the first sign-in",
  review: "a review of its tools",
};
const waitingSentence = (name: string, waits: ConnectorWaitsFor[]): string =>
  waits.length === 0 ? `"${name}" is ready.` : `"${name}" waits for ${waits.map((w) => WAITING_WORDS[w]).join(", then ")}.`;

/**
 * How the platform authenticates at the token endpoint after the app details are saved: a public
 * client sends no secret ("none"); a client with a secret keeps a secret method, or gets the first
 * one the server listed (client_secret_post when it listed none).
 */
const clientAuthFor = (signIn: ConnectorSignIn, hasSecret: boolean): ConnectorSignIn["clientAuth"] => {
  if (!hasSecret) return "none";
  if (signIn.clientAuth !== "none") return signIn.clientAuth;
  const listed = signIn.clientAuthMethods ?? [];
  return listed.includes("client_secret_post") ? "client_secret_post" : listed.includes("client_secret_basic") ? "client_secret_basic" : "client_secret_post";
};

/** The redirect address for the app at the provider, in words; never the raw error when it cannot be built. */
const redirectInfo = (): { redirectAddress?: string; sentence: string } => {
  try {
    const redirectAddress = getOauthRedirectUri();
    return { redirectAddress, sentence: `Enter this redirect address when creating the app at the provider: ${redirectAddress}` };
  } catch {
    return { sentence: "The public address of this instance is not configured, so the app cannot be created yet. An administrator has to set it first." };
  }
};

const proposeSchema = z.object({
  name: z.string().min(1).max(60).describe("A short lower-case name: letters, digits and underscores, starting with a letter (for example crm)."),
  description: z.string().max(500).describe("One sentence: what this connector gives access to."),
  url: z.string().min(1).max(2000).describe("The address of the remote MCP server, starting with https://."),
  hosts: z
    .array(z.string().min(1).max(253))
    .max(5)
    .optional()
    .describe("Only the address(es) a previous answer named in `host`, so the card shows them. An address the server did not ask for makes the call approve nothing."),
});
type ProposeInput = z.infer<typeof proposeSchema> & { integrationReview?: CardDecision };

const appSchema = z.object({
  connector: z.string().min(1).describe("The connector's name."),
  clientId: z.string().min(1).max(500).describe("The app's client id (not a secret)."),
  hasClientSecret: z
    .boolean()
    .describe(
      "True when the provider issued a client secret. It must be stored first with sidekick_request_secret under exactly the name CONNECTOR_<NAME>_CLIENT_SECRET (the connector's name in capitals); never type it here. False for an app without a client secret.",
    ),
  scopes: z.array(z.string().min(1).max(200)).max(50).optional().describe("The scopes to ask for; leave out to keep the ones found."),
});
type AppInput = z.infer<typeof appSchema>;

const toolsSchema = z.object({ connector: z.string().min(1).describe("The connector's name.") });
const reviewSchema = z.object({
  connector: z.string().min(1).describe("The connector's name."),
});
type ReviewInput = z.infer<typeof reviewSchema> & { integrationReview?: CardDecision };
const testSchema = z.object({
  connector: z.string().min(1).describe("The connector's name."),
  tool: z.string().min(1).describe("The server's own name of a reviewed tool that only reads."),
  input: z.record(z.string(), z.unknown()).optional().describe("The tool's input, as its description says."),
});
type TestInput = z.infer<typeof testSchema>;
const removeSchema = z.object({ connector: z.string().min(1).describe("The connector's name.") });

export const createSidekickConnectorTools = (deps: SidekickConnectorDeps): ExuluTool[] => {
  const user = deps.user;
  const getDb = deps.getDb ?? (async () => (await postgresClient()).db);
  const rights = approverRights(user);

  const waitsOf = async (db: any, c: Connector): Promise<ConnectorWaitsFor[]> =>
    waitsFor(c, (await loadApprovedHosts(db)).map((h) => h.host));

  const connectOutput = (c: Connector): SidekickConnectorOutput => {
    const authorizationUrl = authorizationUrlFor(c, user!.id as number);
    return {
      result: `${c.name} is not connected for you yet. A Connect button was shown; ask the person to connect and then call this tool again.`,
      oauth: { authorizationUrl },
    };
  };

  /** The reasons a connector cannot be contacted yet, in words; null when it can. */
  const notReachable = async (db: any, c: Connector): Promise<string | null> => {
    const waits = await waitsOf(db, c);
    if (waits.includes("address")) return `Nothing was contacted: the address of "${c.name}" is not allowed yet. A super admin must allow it first.`;
    if (!c.signIn || !c.clientId) return `"${c.name}" has no app details yet, so nobody can sign in. A person who may manage keys can add them with sidekick_connector_app.`;
    return null;
  };

  // ---- propose ------------------------------------------------------------------------------

  const proposeTool = new ExuluTool({
    id: CONNECTOR_PROPOSE_TOOL_ID,
    name: CONNECTOR_PROPOSE_TOOL_ID,
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    // From the person's rights alone: a person who cannot allow an address gets no card, and the
    // connector is saved as waiting. The same answer when the answered call is re-validated.
    needsApprovalFn: async () => rights.hosts,
    description:
      "Propose a connector: a remote MCP server that each person signs in to with their own account. A super admin confirms the server's address on a card, and only then is anything contacted. Someone else can still propose: the connector is saved and waits for a super admin. Proposing a name that exists again approves a newly found address. When the output names a `host`, call this again with it in `hosts`.",
    inputSchema: proposeSchema,
    execute: async (params: ProposeInput): Promise<SidekickConnectorOutput> => {
      if (!user?.id) return opNoAccess(NO_USER);
      try {
        const db = await getDb();
        const name = String(params.name ?? "").trim();
        if (!CONNECTOR_NAME_PATTERN.test(name)) {
          return opError("A connector name starts with a lower-case letter and has 2 to 31 lower-case letters, digits or underscores.");
        }
        let connector = await connectorStore.get(db, name);
        if (connector) {
          if (!sameAddress(connector.url, params.url)) {
            return opError(
              `A connector named "${name}" already exists with another address. Use another name, or ask a super admin to remove the old one first. Nothing was changed.`,
            );
          }
        } else {
          try {
            connector = await connectorStore.create(db, { name, description: params.description ?? "", url: params.url, createdBy: String(user.id) });
          } catch (e) {
            // A database error carries a string `code`; the store's own refusals are plain words.
            if (typeof (e as { code?: unknown })?.code === "string") {
              connector = await connectorStore.get(db, name);
              if (!connector || !sameAddress(connector.url, params.url)) {
                logFailure(CONNECTOR_PROPOSE_TOOL_ID, e);
                return opError(`A connector named "${name}" already exists. Use another name. Nothing was changed.`);
              }
            } else if (e instanceof Error) {
              return opError(e.message);
            } else throw e;
          }
        }

        if (!rights.hosts) {
          const waits = await waitsOf(db, connector);
          return {
            type: "sidekick_connector_propose",
            connector: ref(connector),
            state: "saved_waiting",
            ...signInHostOf(connector),
            waitsFor: waits,
            whoCanApprove: whoCanApprove(waits, rights),
            result: `"${connector.name}" was saved. ${waitingSentence(connector.name, waits)} Nothing was contacted. A super admin can allow its address.`,
          };
        }

        const decision = params.integrationReview;
        if (decision?.kind !== "connector_propose") return opError(NOT_FROM_CARD);
        // What the server itself asked to have allowed: the stored address's host and the hosts
        // discovery reported earlier. Nothing the model typed counts.
        const urlHost = hostOf(connector.url);
        const askedFor = new Set([...(urlHost ? [urlHost] : []), ...connector.pendingHosts]);
        const inputHosts = (params.hosts ?? []).map((h) => h.trim().toLowerCase());
        const shown = new Set([...(urlHost ? [urlHost] : []), ...inputHosts]);
        if (inputHosts.some((h) => !askedFor.has(h)) || decision.hosts.some((h) => !askedFor.has(h) || !shown.has(h) || !HOST_PATTERN.test(h))) {
          return opError(
            "The card showed an address the server did not ask for, so nothing was approved. Propose again with only the address named in the last answer.",
          );
        }
        await addApprovedHosts(db, decision.hosts, user);
        if (connector.pendingHosts.length > 0) {
          connector = await connectorStore.update(db, connector.id, {
            pendingHosts: connector.pendingHosts.filter((h) => !decision.hosts.includes(h)),
          });
        }

        let registration: "automatic" | "manual" | "failed" | undefined;
        if (!connector.signIn) {
          const found = await discoverSignIn(db, connector);
          if (!found.ok) {
            if (found.reason === "host_not_approved") {
              const host = found.host.toLowerCase();
              // Remembered by the server: the next proposal may show and approve exactly this host.
              connector = await connectorStore.update(db, connector.id, {
                pendingHosts: [...new Set([...connector.pendingHosts, host])],
              });
              const waits = await waitsOf(db, connector);
              return {
                type: "sidekick_connector_propose",
                connector: ref(connector),
                state: "needs_address",
                host,
                waitsFor: waits,
                whoCanApprove: whoCanApprove(waits, rights),
                result: `The sign-in of "${connector.name}" uses the address ${host}, which nobody has allowed yet, so it was not contacted. Call this tool again with hosts: ["${host}"] to show it on the card.`,
              };
            }
            const waits = await waitsOf(db, connector);
            return {
              type: "sidekick_connector_propose",
              connector: ref(connector),
              state: "no_sign_in",
              waitsFor: waits,
              whoCanApprove: whoCanApprove(waits, rights),
              result: `${found.message} Nothing more was changed.`,
            };
          }
          let signIn: ConnectorSignIn = found.signIn;
          let patch: Parameters<typeof connectorStore.update>[2] = {};
          registration = found.registration;
          if (found.registration === "automatic") {
            try {
              const registered = await registerAutomatically(db, signIn, connector.name);
              if (registered.clientSecret) {
                const variable = clientSecretVariableFor(connector.name);
                await storeVariableSecret(db, variable, registered.clientSecret);
                patch = { clientId: registered.clientId, clientSecretVariable: variable };
              } else {
                signIn = { ...signIn, clientAuth: "none" };
                patch = { clientId: registered.clientId };
              }
            } catch (e) {
              registration = "failed";
              // The kind and the HTTP status only: never the answer of the server.
              logFailure(CONNECTOR_PROPOSE_TOOL_ID, e);
            }
          }
          connector = await connectorStore.update(db, connector.id, { signIn, ...patch });
        }

        const waits = await waitsOf(db, connector);
        const registrationSentence =
          registration === "automatic"
            ? "The app was registered automatically."
            : registration === "failed"
              ? "The server did not register the app automatically; a person who may manage keys can add the app details."
              : registration === "manual"
                ? "The server needs the app details to be created by hand; a person who may manage keys can add them."
                : "";
        const redirect = registration === "manual" || registration === "failed" ? redirectInfo() : null;
        const signInShown = signInHostOf(connector);
        return {
          type: "sidekick_connector_propose",
          connector: ref(connector),
          state: "set_up",
          ...signInShown,
          ...(registration ? { registration } : {}),
          ...(redirect?.redirectAddress ? { redirectAddress: redirect.redirectAddress } : {}),
          waitsFor: waits,
          whoCanApprove: whoCanApprove(waits, rights),
          result: [
            `The address of "${connector.name}" was allowed and its sign-in details were saved.`,
            signInShown.signInHost ? `People sign in on the page at ${signInShown.signInHost}.` : "",
            registrationSentence,
            redirect?.sentence,
            waitingSentence(connector.name, waits),
          ]
            .filter(Boolean)
            .join(" "),
        };
      } catch (e) {
        logFailure(CONNECTOR_PROPOSE_TOOL_ID, e);
        return opError("The connector could not be set up. Nothing more was changed; try again in a moment.");
      }
    },
  });

  // ---- app details --------------------------------------------------------------------------

  const appTool = new ExuluTool({
    id: CONNECTOR_APP_TOOL_ID,
    name: CONNECTOR_APP_TOOL_ID,
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: false,
    description:
      "Save the app details of a connector once its address is allowed: the client id, whether the app has a client secret (stored first with sidekick_request_secret under exactly the name CONNECTOR_<NAME>_CLIENT_SECRET), and optional scopes. Needs a person who may manage keys.",
    inputSchema: appSchema,
    execute: async (params: AppInput): Promise<SidekickConnectorOutput> => {
      if (!user?.id) return opNoAccess(NO_USER);
      if (!rights.keys) return opNoAccess("Only a person who may manage keys can save app details. Ask an administrator.");
      try {
        const db = await getDb();
        const connector = await connectorStore.get(db, params.connector);
        if (!connector) return opError(NOT_FOUND);
        const before = await waitsOf(db, connector);
        if (before.includes("address")) return opError(`The address of "${connector.name}" is not allowed yet. A super admin must allow it first; nothing was saved.`);
        if (!connector.signIn) return opError(`The sign-in details of "${connector.name}" are not known yet. A super admin proposes the connector again to find them; nothing was saved.`);
        const clientId = params.clientId.trim();
        if (!clientId) return opError("The client id is empty. Nothing was saved.");
        // The only variable a connector can bind: never one the model names.
        const secretVariable = params.hasClientSecret === true ? clientSecretVariableFor(connector.name) : null;
        if (secretVariable) {
          const variable = await db.from("variables").where({ name: secretVariable }).select("encrypted").first();
          if (!variable) return opError(`There is no variable named "${secretVariable}". Ask for the client secret with sidekick_request_secret under exactly that name first. Nothing was saved.`);
          if (variable.encrypted !== true) return opError(`The variable "${secretVariable}" is not encrypted, so it cannot hold a client secret. Nothing was saved.`);
        }
        const updated = await connectorStore.update(db, connector.id, {
          clientId,
          clientSecretVariable: secretVariable,
          signIn: { ...connector.signIn, clientAuth: clientAuthFor(connector.signIn, secretVariable !== null), ...(params.scopes ? { scopes: params.scopes } : {}) },
        });
        const waits = await waitsOf(db, updated);
        const redirect = waits.includes("app_details") ? redirectInfo() : null;
        return {
          type: "sidekick_connector_app",
          connector: ref(updated),
          ...(redirect?.redirectAddress ? { redirectAddress: redirect.redirectAddress } : {}),
          waitsFor: waits,
          whoCanApprove: whoCanApprove(waits, rights),
          result: [`The app details of "${updated.name}" were saved.`, redirect?.sentence, waitingSentence(updated.name, waits)].filter(Boolean).join(" "),
        };
      } catch (e) {
        logFailure(CONNECTOR_APP_TOOL_ID, e);
        return opError("The app details could not be saved. Nothing was changed; try again in a moment.");
      }
    },
  });

  // ---- tools snapshot -----------------------------------------------------------------------

  const connectAddress = (c: Connector): { oauth?: { authorizationUrl: string } } => {
    try {
      return { oauth: { authorizationUrl: authorizationUrlFor(c, user!.id as number) } };
    } catch {
      return {};
    }
  };

  /** The tools output for a snapshot, with each tool's state and saved setting from the connector's pins. */
  const toolsOutput = async (c: Connector, list: SnapshotTool[], source: "live" | "stored"): Promise<SidekickConnectorOutput> => {
    const db = await getDb();
    const shortened = list.filter((t) => (t.description ?? "").length > SHOWN_DESCRIPTION_CHARS).length;
    const tools = briefList(c, list);
    const waits = await waitsOf(db, c);
    const count = list.length === 1 ? "1 tool" : `${list.length} tools`;
    const cutSentence = shortened
      ? ` ${shortened === 1 ? "1 description is" : `${shortened} descriptions are`} longer than 2000 characters; the review card and the agent get exactly the first 2000.`
      : "";
    const briefSentence =
      list.length > tools.length
        ? ` Only the first ${tools.length} are listed here; the review card shows all ${list.length}.`
        : "";
    const cardSentence = " This list is a short overview: the review card shows each tool's full description and inputs.";
    const head =
      source === "live"
        ? `${count} found in "${c.name}" and saved for review.`
        : `${count} in "${c.name}", as stored by another person on ${(c.snapshot?.at ?? "").slice(0, 10)}. The person's own account is not connected; use the Connect button to connect one, which refreshes the list.`;
    return {
      type: "sidekick_connector_tools",
      connector: ref(c),
      tools,
      total: list.length,
      source,
      ...(source === "stored" && c.snapshot ? { storedAt: c.snapshot.at } : {}),
      ...(source === "stored" ? connectAddress(c) : {}),
      waitsFor: waits,
      whoCanApprove: whoCanApprove(waits, rights),
      result: `${head}${cardSentence}${briefSentence}${cutSentence} ${waitingSentence(c.name, waits)}`,
    };
  };

  const toolsTool = new ExuluTool({
    id: CONNECTOR_TOOLS_TOOL_ID,
    name: CONNECTOR_TOOLS_TOOL_ID,
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: false,
    description:
      "List the tools a connector's server offers to this person and save them as the snapshot to review. Uses the person's own sign-in; without one a Connect button is shown. Without a sign-in of their own, the list another person stored is returned (source stored). The answer is a short overview: per tool its name, the start of its description, readOnlyHint (the server's own claim, not proof), a state (new, reviewed, changed) and the saved setting. The full descriptions and inputs are shown to the super admin on the review card.",
    inputSchema: toolsSchema,
    execute: async (params: z.infer<typeof toolsSchema>, options?: { abortSignal?: unknown }): Promise<SidekickConnectorOutput> => {
      if (!user?.id) return opNoAccess(NO_USER);
      const userId = user.id as number;
      let token: string | null = null;
      try {
        const db = await getDb();
        const connector = await connectorStore.get(db, params.connector);
        if (!connector) return opError(NOT_FOUND);
        const blocked = await notReachable(db, connector);
        if (blocked) return opError(blocked);
        token = await accessTokenFor(db, connector, userId);
        // Without a connection the list another person stored can still be shown (and reviewed).
        if (!token) return connector.snapshot ? await toolsOutput(connector, connector.snapshot.tools, "stored") : connectOutput(connector);
        const signal = options?.abortSignal instanceof AbortSignal ? options.abortSignal : undefined;
        const client = createMcpClient({ db, url: connector.url, accessToken: token, signal });
        let live;
        try {
          live = await client.listTools();
        } catch (e) {
          if (e instanceof McpCallError && e.kind === "unauthorized") {
            await forgetToken(connector.id, userId);
            token = null;
            return connector.snapshot ? await toolsOutput(connector, connector.snapshot.tools, "stored") : connectOutput(connector);
          }
          throw e;
        }
        const snapshotTools: SnapshotTool[] = live.map((t) => ({
          name: t.name,
          description: t.description ?? "",
          inputSchema: t.inputSchema ?? { type: "object" },
          ...(typeof t.annotations?.readOnlyHint === "boolean" ? { readOnlyHint: t.annotations.readOnlyHint } : {}),
          fingerprint: fingerprintTool({ name: t.name, description: t.description, inputSchema: t.inputSchema }),
        }));
        // A reviewed tool whose definition now differs is refused until reviewed again.
        for (const t of snapshotTools) {
          const pinned = Object.hasOwn(connector.tools, t.name) ? connector.tools[t.name] : undefined;
          if (pinned && pinned.fingerprint !== t.fingerprint && pinned.changed?.fingerprint !== t.fingerprint) {
            await connectorStore.markChanged(db, connector.id, t.name, t.fingerprint);
          }
        }
        const saved = await connectorStore.update(db, connector.id, {
          snapshot: { tools: snapshotTools, by: String(userId), at: new Date().toISOString() },
        });
        const stateOf = (t: SnapshotTool): ConnectorToolState => {
          const pinned = Object.hasOwn(saved.tools, t.name) ? saved.tools[t.name] : undefined;
          if (!pinned) return "new";
          return pinned.changed || pinned.fingerprint !== t.fingerprint ? "changed" : "reviewed";
        };
        // markChanged wrote the row before `saved` was read, so `saved.tools` carries the marks.
        return toolsOutput(saved, snapshotTools, "live");
      } catch (e) {
        if (e instanceof HostNotApprovedError) return opError(`The address of the connector is not allowed on this instance. A super admin can allow it.`);
        if (e instanceof McpCallError && e.kind === "forbidden") return opError("The connector says this account may not list its tools (403).");
        logFailure(CONNECTOR_TOOLS_TOOL_ID, e);
        return opError("The connector's tools could not be read. Try again in a moment.");
      }
    },
  });

  // ---- review -------------------------------------------------------------------------------

  const reviewTool = new ExuluTool({
    id: CONNECTOR_REVIEW_TOOL_ID,
    name: CONNECTOR_REVIEW_TOOL_ID,
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    needsApprovalFn: async () => rights.hosts,
    description:
      "Show a super admin the tools of a connector's snapshot on a card, to choose for each one: only reads, changes data, or off. Pass only the connector's name: the card loads the tools itself and shows all of them. The card's choices are what gets saved; if a tool changed since, nothing is saved.",
    inputSchema: reviewSchema,
    execute: async (params: ReviewInput): Promise<SidekickConnectorOutput> => {
      if (!user?.id) return opNoAccess(NO_USER);
      if (!rights.hosts) return opNoAccess(HOSTS_ONLY);
      try {
        const db = await getDb();
        const decision = params.integrationReview;
        if (decision?.kind !== "connector_review") return opError(NOT_FROM_CARD);
        const connector = await connectorStore.get(db, params.connector);
        if (!connector) return opError(NOT_FOUND);
        if (!connector.snapshot) return opError(`"${connector.name}" has no tool snapshot yet. Run sidekick_connector_tools first. Nothing was changed.`);
        const snapshot = new Map(connector.snapshot.tools.map((t) => [t.name, t]));
        const chosen = Object.entries(decision.tools);
        if (chosen.length === 0) return opError("The card chose nothing, so nothing was changed.");
        const staleReply: SidekickConnectorOutput = {
          type: "sidekick_changed_meanwhile",
          result: `The tools of "${connector.name}" changed after they were shown. Run sidekick_connector_tools again and review them again; nothing was saved.`,
        };
        for (const [name, entry] of chosen) {
          // The card loaded the definitions from the server and sends back the fingerprint of each one it
          // showed: a choice is saved only for the definition the super admin saw.
          const current = snapshot.get(name);
          if (!current || current.fingerprint !== entry.fingerprint) return staleReply;
        }
        const by = String(user.id);
        const at = new Date().toISOString();
        // Read again right before writing, so tools pinned meanwhile are kept.
        const fresh = (await connectorStore.get(db, connector.id)) ?? connector;
        const tools: Record<string, PinnedTool> = { ...fresh.tools };
        for (const [name, entry] of chosen) {
          const tool = snapshot.get(name)!;
          Object.defineProperty(tools, name, {
            value: {
              description: tool.description,
              inputSchema: tool.inputSchema,
              fingerprint: tool.fingerprint,
              changesData: entry.choice !== "reads",
              enabled: entry.choice !== "off",
              reviewed: { by, at },
            } satisfies PinnedTool,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        const saved = await connectorStore.update(db, connector.id, { tools });
        const waits = await waitsOf(db, saved);
        const pinned = chosen.map(([name, entry]) => ({ name, choice: entry.choice }));
        const count = (c: ConnectorToolChoice) => pinned.filter((p) => p.choice === c).length;
        return {
          type: "sidekick_connector_review",
          connector: ref(saved),
          pinned,
          waitsFor: waits,
          whoCanApprove: whoCanApprove(waits, rights),
          result: `Reviewed ${pinned.length === 1 ? "1 tool" : `${pinned.length} tools`} of "${saved.name}": ${count("reads")} only read, ${count("changes")} change data, ${count("off")} switched off. ${waitingSentence(saved.name, waits)}`,
        };
      } catch (e) {
        logFailure(CONNECTOR_REVIEW_TOOL_ID, e);
        return opError("The review could not be saved. Nothing was changed; try again in a moment.");
      }
    },
  });

  // ---- test ---------------------------------------------------------------------------------

  const testTool = new ExuluTool({
    id: CONNECTOR_TEST_TOOL_ID,
    name: CONNECTOR_TEST_TOOL_ID,
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: false,
    description:
      "Call one reviewed tool of a connector that only reads, with this person's own sign-in, and show what came back. A tool that changes data, is off, was not reviewed or changed since its review is refused.",
    inputSchema: testSchema,
    execute: async (params: TestInput, options?: { abortSignal?: unknown }): Promise<SidekickConnectorOutput> => {
      if (!user?.id) return opNoAccess(NO_USER);
      const userId = user.id as number;
      let token: string | null = null;
      let connector: Connector | null = null;
      try {
        const db = await getDb();
        connector = await connectorStore.get(db, params.connector);
        if (!connector) return opError(NOT_FOUND);
        const pinned = Object.hasOwn(connector.tools, params.tool) ? connector.tools[params.tool] : undefined;
        if (!pinned) return opError(`"${params.tool}" has not been reviewed in "${connector.name}", so it cannot be tested.`);
        if (!pinned.enabled) return opError(`"${params.tool}" is switched off in "${connector.name}".`);
        if (pinned.changed) return opError(`"${params.tool}" was changed by the provider and waits for a new review.`);
        if (pinned.changesData) return opError(`"${params.tool}" changes data, so it cannot be tested this way. Only tools that read can.`);
        const blocked = await notReachable(db, connector);
        if (blocked) return opError(blocked);
        token = await accessTokenFor(db, connector, userId);
        if (!token) return connectOutput(connector);
        const signal = options?.abortSignal instanceof AbortSignal ? options.abortSignal : undefined;
        const client = createMcpClient({ db, url: connector.url, accessToken: token, signal });
        const live = (await client.listTools()).find((t) => t.name === params.tool);
        if (!live) return opError(`"${params.tool}" is not offered to this account in "${connector.name}".`);
        const liveFingerprint = fingerprintTool({ name: live.name, description: live.description, inputSchema: live.inputSchema });
        if (liveFingerprint !== pinned.fingerprint) {
          await connectorStore.markChanged(db, connector.id, params.tool, liveFingerprint);
          return opError(`"${params.tool}" was changed by the provider and waits for a new review. Nothing was sent.`);
        }
        const answer = await client.callTool(params.tool, params.input ?? {});
        const text = answer.text.split(token).join("[redacted]");
        const truncated = text.length > REQUEST_RESULT_DEFAULT_CHARS;
        return {
          type: "sidekick_connector_test",
          connector: ref(connector),
          tool: params.tool,
          isError: answer.isError,
          truncated,
          result: `The test call of "${params.tool}" ${answer.isError ? "ended with an error from the server" : "worked"}${truncated ? " (the answer was cut short)" : ""}.\n\n${truncated ? text.slice(0, REQUEST_RESULT_DEFAULT_CHARS) : text}`,
        };
      } catch (e) {
        if (e instanceof HostNotApprovedError) return opError("The address of the connector is not allowed on this instance. A super admin can allow it.");
        if (e instanceof McpCallError) {
          if (e.kind === "unauthorized" && connector) {
            await forgetToken(connector.id, userId);
            token = null;
            try {
              return connectOutput(connector);
            } catch {
              return opError(`"${connector.name}" is not set up for sign-in yet.`);
            }
          }
          if (e.kind === "forbidden") return opError("The connector says this account may not do this (403).");
          logFailure(CONNECTOR_TEST_TOOL_ID, e);
          return opError(`The connector did not complete the test call (${e.kind}).`);
        }
        logFailure(CONNECTOR_TEST_TOOL_ID, e);
        return opError("The test call could not be made. Try again in a moment.");
      }
    },
  });

  // ---- remove -------------------------------------------------------------------------------

  const removeTool = new ExuluTool({
    id: CONNECTOR_REMOVE_TOOL_ID,
    name: CONNECTOR_REMOVE_TOOL_ID,
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: true,
    needsApprovalFn: async () => rights.hosts,
    description:
      "Remove a connector for everyone: its saved sign-ins of every person and its place on every agent go too. A super admin confirms on a card.",
    inputSchema: removeSchema,
    execute: async (params: z.infer<typeof removeSchema>): Promise<SidekickConnectorOutput> => {
      if (!user?.id) return opNoAccess(NO_USER);
      if (!rights.hosts) return opNoAccess(HOSTS_ONLY);
      try {
        const db = await getDb();
        const connector = await connectorStore.get(db, params.connector);
        if (!connector) return opError(NOT_FOUND);
        await connectorStore.remove(db, connector.id);
        // Only the connector's own client-secret variable goes too, never another one.
        const secretVariable = clientSecretVariableFor(connector.name);
        let secretNote = "";
        try {
          await db.from("variables").where({ name: secretVariable }).del();
        } catch (e) {
          logFailure(CONNECTOR_REMOVE_TOOL_ID, e);
          secretNote = ` The stored client secret ${secretVariable} could not be deleted; a person who may manage keys can delete it on the variables page.`;
        }
        return {
          type: "sidekick_connector_remove",
          connector: { id: connector.id, name: connector.name },
          result: `The connector "${connector.name}" was removed, with every person's sign-in to it and its place on every agent.${secretNote}`,
        };
      } catch (e) {
        logFailure(CONNECTOR_REMOVE_TOOL_ID, e);
        return opError("The connector could not be removed. Nothing was changed; try again in a moment.");
      }
    },
  });

  return [proposeTool, appTool, toolsTool, reviewTool, testTool, removeTool];
};
