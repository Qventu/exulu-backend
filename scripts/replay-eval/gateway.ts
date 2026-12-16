// Pure helpers for talking to the gateway: how the key is sent and the pre-run summary.
// No network here; run.ts does the I/O.

/** The gateway is an authenticated passthrough that only accepts this header by default. */
export const DEFAULT_AUTH_HEADER = "exulu-api-key";

export type GatewayAuth = {
    /** Passed to createOpenAICompatible (it requires a non-empty apiKey). */
    apiKey: string;
    /** Extra provider headers (header mode only). */
    headers: Record<string, string>;
    /** Headers for a plain fetch (the /v1/models check), the same credentials. */
    requestHeaders: Record<string, string>;
    /** Header the key travels in, for display. Never the key itself. */
    headerName: string;
};

/**
 * Provider options for the key. Default: the key goes in `exulu-api-key` (or the header named by
 * REPLAY_LITELLM_AUTH_HEADER) and createOpenAICompatible gets a placeholder apiKey. When the
 * header is `authorization`, the key is the apiKey and the SDK sends it as Bearer.
 */
export function gatewayAuth(key: string, headerEnv: string | undefined): GatewayAuth {
    const name = headerEnv?.trim() || DEFAULT_AUTH_HEADER;
    if (name.toLowerCase() === "authorization") {
        return { apiKey: key, headers: {}, requestHeaders: { Authorization: `Bearer ${key}` }, headerName: "authorization" };
    }
    return { apiKey: "x", headers: { [name]: key }, requestHeaders: { [name]: key }, headerName: name };
}

export type PreRunSummary = {
    host: string;
    headerName: string;
    judgeModel: string;
    fixtureCount: number;
    spentEur: number;
    capEur: number;
    /** Extra lines (the answer-model table), appended as given. */
    extra?: string;
};

/** The no-`--yes` summary. Takes the header NAME only; the key never reaches this function. */
export function formatPreRunSummary(s: PreRunSummary): string {
    return (
        `[replay] gateway ${s.host} (key sent in header ${s.headerName}); judge ${s.judgeModel}; ${s.fixtureCount} fixtures; ` +
        `spent EUR ${s.spentEur.toFixed(2)}, remaining EUR ${(s.capEur - s.spentEur).toFixed(2)} of ${s.capEur}.` +
        (s.extra ? `\n${s.extra}` : "")
    );
}
