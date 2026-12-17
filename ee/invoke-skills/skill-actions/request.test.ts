import type { RequestDefinition } from "./schema";
import {
  fingerprintRequest,
  renderRequest,
  requestHost,
  requestKeyNames,
  RequestTemplateError,
} from "./request";

const def = (over: Partial<RequestDefinition> = {}): RequestDefinition => ({
  method: "GET",
  url: "https://API.Example.com/v1/items/{{input:id}}",
  headers: {},
  query: {},
  changesData: false,
  ...over,
});

describe("renderRequest", () => {
  test("percent-encodes inputs in the path and query", () => {
    const r = renderRequest(
      def({ url: "https://api.example.com/v1/items/{{input:id}}?q={{input:id}}", query: { s: "{{input:id}}" } }),
      { id: "a/b?c#d e" },
      {},
    );
    expect(r.url).toBe("https://api.example.com/v1/items/a%2Fb%3Fc%23d%20e?q=a%2Fb%3Fc%23d%20e&s=a%2Fb%3Fc%23d+e");
    expect(r.method).toBe("GET");
  });

  test('an input containing "{{key:X}}" is inserted as text, not expanded', () => {
    const r = renderRequest(
      def({ headers: { "X-Note": "{{input:id}}" }, body: "{{input:id}}", method: "POST" }),
      { id: "{{key:X}}" },
      { X: "SECRET" },
    );
    expect(r.headers["X-Note"]).toBe("{{key:X}}");
    expect(r.body).toBe("{{key:X}}");
    expect(r.url).toContain(encodeURIComponent("{{key:X}}"));
    expect(JSON.stringify(r)).not.toContain("SECRET");
  });

  test("a JSON body gets inputs as JSON strings and sets content-type", () => {
    const evil = 'x", "admin": true, "y": "\n';
    const r = renderRequest(
      def({ method: "POST", body: { filters: [{ value: "{{input:id}}", n: 1 }], note: "hi {{input:id}}" } }),
      { id: evil },
      {},
    );
    expect(JSON.parse(r.body!)).toEqual({ filters: [{ value: evil, n: 1 }], note: `hi ${evil}` });
    expect(r.headers["content-type"]).toBe("application/json");
  });

  test("a JSON body keeps the content-type the definition sets", () => {
    const r = renderRequest(
      def({ method: "POST", headers: { "Content-Type": "application/vnd.api+json" }, body: { a: "b" } }),
      { id: "1" },
      {},
    );
    expect(r.headers).toEqual({ "Content-Type": "application/vnd.api+json" });
  });

  test("a text body gets inputs verbatim", () => {
    const r = renderRequest(def({ method: "POST", body: 'a "{{input:id}}"\nb' }), { id: 'q"\n' }, {});
    expect(r.body).toBe('a "q"\n"\nb');
    expect(r.headers["content-type"]).toBeUndefined();
  });

  test("a key goes into the header or query value it was placed in", () => {
    const r = renderRequest(
      def({
        url: "https://api.example.com/x?k={{key:URLKEY}}",
        headers: { Authorization: "Bearer {{key:TOKEN}}" },
        query: { api_key: "{{key:QKEY}}" },
      }),
      {},
      { TOKEN: "t0k", QKEY: "a b&c", URLKEY: "u&v" },
    );
    expect(r.headers.Authorization).toBe("Bearer t0k");
    expect(r.url).toBe("https://api.example.com/x?k=u%26v&api_key=a+b%26c");
  });

  test("a missing key or input throws RequestTemplateError naming it, never a key value", () => {
    const d = def({ headers: { A: "{{key:TOKEN}}" } });
    expect(() => renderRequest(d, { id: "1" }, {})).toThrow(RequestTemplateError);
    expect(() => renderRequest(d, { id: "1" }, {})).toThrow(/TOKEN/);
    expect(() => renderRequest(d, {}, { TOKEN: "s3cret-value" })).toThrow(/"id"|id/);
    try {
      renderRequest(d, {}, { TOKEN: "s3cret-value" });
    } catch (e: any) {
      expect(e.message).not.toContain("s3cret-value");
    }
  });

  test("a header value with a line break after rendering is refused, without the value in the message", () => {
    const d = def({ headers: { "X-A": "{{input:id}}", Authorization: "{{key:TOKEN}}" } });
    expect(() => renderRequest(d, { id: "a\r\nX-Evil: 1" }, { TOKEN: "t" })).toThrow(RequestTemplateError);
    try {
      renderRequest(d, { id: "ok" }, { TOKEN: "sec\nret" });
      throw new Error("should have thrown");
    } catch (e: any) {
      expect(e).toBeInstanceOf(RequestTemplateError);
      expect(e.message).not.toContain("sec");
    }
  });

  test("an input cannot move the request to another host or climb the path", () => {
    const d = def({ url: "https://api.example.com/v1/{{input:id}}" });
    for (const id of ["../../admin", "@evil.com", "..", ".", "%2e%2e", "\\..\\x"]) {
      const r = (() => {
        try {
          return renderRequest(d, { id }, {});
        } catch (e) {
          expect(e).toBeInstanceOf(RequestTemplateError);
          return null;
        }
      })();
      if (r) {
        const u = new URL(r.url);
        expect(u.host).toBe("api.example.com");
        expect(u.pathname.split("/")).not.toContain("..");
        expect(u.pathname.split("/")).not.toContain(".");
      }
    }
    expect(() => renderRequest(d, { id: ".." }, {})).toThrow(RequestTemplateError);
  });

  test("a key in the path or the body is refused at render time too", () => {
    expect(() => renderRequest(def({ url: "https://api.example.com/{{key:K}}" }), {}, { K: "v" })).toThrow(
      RequestTemplateError,
    );
    expect(() => renderRequest(def({ method: "POST", body: { a: "{{key:K}}" } }), { id: "1" }, { K: "v" })).toThrow(
      RequestTemplateError,
    );
  });

  test("a placeholder before the path is refused at render time", () => {
    expect(() => renderRequest(def({ url: "https://{{input:id}}.example.com/x" }), { id: "a" }, {})).toThrow(
      RequestTemplateError,
    );
  });

  test("an unknown {{...}} is refused", () => {
    expect(() => renderRequest(def({ headers: { A: "{{ input:id }}" } }), { id: "1" }, {})).toThrow(/\{\{ input:id \}\}/);
  });
});

describe("fingerprintRequest", () => {
  const base = def({
    method: "POST",
    headers: { A: "1", B: "{{key:K}}" },
    query: { x: "1", y: "{{input:id}}" },
    body: { a: 1 },
    changesData: true,
  });

  test("is a sha256 hex string, stable across key order of headers and query", () => {
    const f = fingerprintRequest(base);
    expect(f).toMatch(/^[0-9a-f]{64}$/);
    const reordered = { ...base, headers: { B: "{{key:K}}", A: "1" }, query: { y: "{{input:id}}", x: "1" } };
    expect(fingerprintRequest(reordered)).toBe(f);
  });

  test.each([
    ["method", { method: "PUT" as const }],
    ["url", { url: "https://API.Example.com/v2/items/{{input:id}}" }],
    ["a header", { headers: { A: "2", B: "{{key:K}}" } }],
    ["where the key goes", { headers: { A: "1", C: "{{key:K}}" } }],
    ["a query entry", { query: { x: "2", y: "{{input:id}}" } }],
    ["changesData", { changesData: false }],
  ])("changes when %s changes", (_n, over) => {
    expect(fingerprintRequest({ ...base, ...over })).not.toBe(fingerprintRequest(base));
  });

  test("does not change when only the body changes", () => {
    expect(fingerprintRequest({ ...base, body: { a: 2, b: ["{{input:id}}"] } })).toBe(fingerprintRequest(base));
    expect(fingerprintRequest({ ...base, body: undefined })).toBe(fingerprintRequest(base));
  });
});

describe("requestHost and requestKeyNames", () => {
  test("requestHost lower-cases and leaves out the port", () => {
    expect(requestHost(def())).toBe("api.example.com");
    expect(requestHost(def({ url: "https://Api.Example.COM:8443/x" }))).toBe("api.example.com");
  });

  test("requestKeyNames finds names in headers and query, sorted and unique", () => {
    expect(
      requestKeyNames(
        def({
          url: "https://a.example.com/x?k={{key:ZED}}",
          headers: { A: "Bearer {{key:TOKEN}} {{key:TOKEN}}" },
          query: { q: "{{key:ALPHA}}", r: "{{input:id}}" },
        }),
      ),
    ).toEqual(["ALPHA", "TOKEN", "ZED"]);
    expect(requestKeyNames(def())).toEqual([]);
  });
});
