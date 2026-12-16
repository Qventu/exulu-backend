import { DEFAULT_AUTH_HEADER, formatPreRunSummary, gatewayAuth } from "./gateway";

const KEY = "sk-SECRET-KEY-123";

describe("gatewayAuth", () => {
    test("default: the key travels in exulu-api-key, the SDK gets a placeholder", () => {
        const auth = gatewayAuth(KEY, undefined);
        expect(auth.headerName).toBe(DEFAULT_AUTH_HEADER);
        expect(auth.apiKey).toBe("x");
        expect(auth.headers).toEqual({ "exulu-api-key": KEY });
        expect(auth.requestHeaders).toEqual({ "exulu-api-key": KEY });
    });

    test("a custom header name is used as given; blank falls back to the default", () => {
        expect(gatewayAuth(KEY, "x-gateway-key").headers).toEqual({ "x-gateway-key": KEY });
        expect(gatewayAuth(KEY, "  ").headerName).toBe("exulu-api-key");
    });

    test("authorization mode keeps Bearer: the key is the apiKey, no extra header", () => {
        const auth = gatewayAuth(KEY, "Authorization");
        expect(auth.apiKey).toBe(KEY);
        expect(auth.headers).toEqual({});
        expect(auth.requestHeaders).toEqual({ Authorization: `Bearer ${KEY}` });
    });

    test("the key never appears in the pre-run summary", () => {
        for (const env of [undefined, "authorization"]) {
            const auth = gatewayAuth(KEY, env);
            const text = formatPreRunSummary({
                host: "gw.example", headerName: auth.headerName, judgeModel: "j", fixtureCount: 1, spentEur: 0, capEur: 100,
            });
            expect(text).not.toContain(KEY);
            expect(text).toContain(auth.headerName);
        }
    });
});
