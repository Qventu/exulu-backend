export type Stamp = { by: string; at: string };
export type ClientAuth = "client_secret_post" | "client_secret_basic" | "none";
export type ConnectorSignIn = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  clientAuth: ClientAuth;
  /** The token endpoint auth methods the server listed (absent on rows saved before this was kept). */
  clientAuthMethods?: ClientAuth[];
  scopes: string[];
  resource: string; // the value sent as `resource`
};
export type PinnedTool = {
  description: string;
  inputSchema: unknown; // JSON Schema as the server sent it
  fingerprint: string;
  changesData: boolean;
  enabled: boolean;
  reviewed: Stamp;
  /** Set when a live definition differed: the tool is refused until reviewed again. */
  changed?: { fingerprint: string; at: string };
};
export type SnapshotTool = {
  name: string;
  description: string;
  inputSchema: unknown;
  readOnlyHint?: boolean;
  fingerprint: string;
};
export type Connector = {
  id: string;
  name: string;
  description: string;
  url: string;
  signIn: ConnectorSignIn | null;
  clientId: string | null;
  clientSecretVariable: string | null;
  /** Hosts discovery named that a super admin has not allowed yet; the next proposal shows them on the card. */
  pendingHosts: string[];
  tools: Record<string, PinnedTool>;
  snapshot: { tools: SnapshotTool[]; by: string; at: string } | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};
export type ConnectorWaitsFor = "address" | "app_details" | "first_sign_in" | "review";

export const CONNECTOR_PROVIDER_PREFIX = "connector:";
export const providerKeyOf = (connectorId: string): string => `${CONNECTOR_PROVIDER_PREFIX}${connectorId}`;
export const connectorIdOf = (providerKey: string): string | null =>
  providerKey.startsWith(CONNECTOR_PROVIDER_PREFIX) && providerKey.length > CONNECTOR_PROVIDER_PREFIX.length
    ? providerKey.slice(CONNECTOR_PROVIDER_PREFIX.length)
    : null;
export const CONNECTOR_NAME_PATTERN = /^[a-z][a-z0-9_]{1,30}$/;
export const CONNECTOR_TOOL_TYPE = "connector"; // agent.tools row type
/** The only variable that can hold a connector's client secret. */
export const clientSecretVariableFor = (connectorName: string): string => `CONNECTOR_${connectorName.toUpperCase()}_CLIENT_SECRET`;
