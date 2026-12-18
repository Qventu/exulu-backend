import type { RequestDefinition } from "./schema";
import {
  fingerprintRequest,
  renderRequest,
  requestHost,
  requestKeyNames,
  requestPath,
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
    expect(() => renderRequest(d, { id: "1" }, {})).toThrow(new RequestTemplateError('missing key "TOKEN"'));
    expect(() => renderRequest(d, {}, { TOKEN: "s3cret-value" })).toThrow(
      new RequestTemplateError('missing input "id"'),
    );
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
    for (const id of ["..", "."]) {
      expect(() => renderRequest(d, { id }, {})).toThrow(RequestTemplateError);
    }
    for (const id of ["../../admin", "@evil.com", "%2e%2e", "\\..\\x", "a/../b"]) {
      const u = new URL(renderRequest(d, { id }, {}).url);
      expect(u.host).toBe("api.example.com");
      expect(u.pathname.split("/")).not.toContain("..");
      expect(u.pathname.split("/")).not.toContain(".");
      expect(u.pathname.startsWith("/v1/")).toBe(true);
      expect(u.pathname.split("/").length).toBe(3);
    }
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

  test("an empty input in the path is refused", () => {
    expect(() => renderRequest(def(), { id: "" }, {})).toThrow(RequestTemplateError);
    expect(() =>
      renderRequest(def({ url: "https://api.example.com/users/{{input:id}}/posts" }), { id: "" }, {}),
    ).toThrow(new RequestTemplateError('the input "id" is empty and is used in the url path'));
  });

  test("absent optional inputs: query entry dropped, URL query and text body empty, JSON string empty", () => {
    const d = def({
      method: "POST",
      url: "https://api.example.com/x?u={{input:note}}&k=1",
      query: { a: "{{input:note}}", b: "fixed", c: "pre-{{input:note}}" },
      body: { s: "v {{input:note}}", n: 1 },
    });
    const r = renderRequest(d, {}, {}, ["note"]);
    expect(r.url).toBe("https://api.example.com/x?u=&k=1&b=fixed");
    expect(JSON.parse(r.body!)).toEqual({ s: "v ", n: 1 });
    expect(renderRequest(def({ method: "POST", body: "t={{input:note}}", url: "https://a.example.com/x" }), {}, {}, ["note"]).body).toBe("t=");
    // an absent optional input in a header is refused, not sent empty
    expect(() => renderRequest(def({ url: "https://a.example.com/x", headers: { "If-Match": "{{input:note}}" } }), {}, {}, ["note"])).toThrow(
      new RequestTemplateError('the header "If-Match" uses the optional input "note", which is absent'),
    );
    // given (even empty) is kept
    expect(renderRequest(d, { note: "" }, {}, ["note"]).url).toBe("https://api.example.com/x?u=&k=1&a=&b=fixed&c=pre-");
  });

  test("a missing input that is not listed as optional still throws", () => {
    expect(() => renderRequest(def({ url: "https://a.example.com/x", query: { a: "{{input:id}}" } }), {}, {}, ["other"])).toThrow(
      new RequestTemplateError('missing input "id"'),
    );
  });

  test("a header value outside printable latin-1 is refused, naming the header only", () => {
    for (const v of ["a\u0001b", "a\u007fb", "a\u0100b", "a\u2028b", "a\u{1F600}"]) {
      const d = def({ headers: { "X-A": "{{input:id}}" } });
      let err: any;
      try {
        renderRequest(d, { id: v }, {});
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RequestTemplateError);
      expect(err.message).toBe('the value of the header "X-A" contains a character that is not allowed');
    }
    expect(renderRequest(def({ headers: { "X-A": "{{input:id}}" } }), { id: "tab\there \u00e9" }, {}).headers["X-A"]).toBe("tab\there \u00e9");
  });

  test("an unparsable rendered url is a RequestTemplateError without the url in it", () => {
    let err: any;
    try {
      renderRequest(def({ url: "https://api.example.com:99999/x?k={{key:K}}" }), {}, { K: "topsecret" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RequestTemplateError);
    expect(err.message).not.toContain("topsecret");
    expect(err.message).not.toContain("99999");
  });

  test("a written url with a backslash, tab, newline or space is refused at render time", () => {
    for (const url of ["https://api.example.com/v1/..\\admin", "https://api.example.com/v1/.\t./admin", "https://api.example.com/v1/.\n./a", "https://api.example.com/v1/a b"]) {
      expect(() => renderRequest(def({ url }), { id: "1" }, {})).toThrow(RequestTemplateError);
    }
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

  test("changes when the body changes (RPC-style endpoints: the body decides the call)", () => {
    const f = fingerprintRequest(base);
    expect(fingerprintRequest({ ...base, body: { a: 2 } })).not.toBe(f);
    expect(fingerprintRequest({ ...base, body: undefined })).not.toBe(f);
    expect(fingerprintRequest({ ...base, body: "a" })).not.toBe(fingerprintRequest({ ...base, body: { a: "a" } }));
    expect(fingerprintRequest({ ...base, body: "{\"a\":1}" })).not.toBe(f);
  });

  test("reordering keys inside a JSON body template does not change it", () => {
    const a = fingerprintRequest({ ...base, body: { x: 1, y: { p: [1, { m: 1, n: 2 }], q: "s" } } });
    const b = fingerprintRequest({ ...base, body: { y: { q: "s", p: [1, { n: 2, m: 1 }] }, x: 1 } });
    expect(a).toBe(b);
    expect(fingerprintRequest({ ...base, body: { x: [1, 2] } })).not.toBe(
      fingerprintRequest({ ...base, body: { x: [2, 1] } }),
    );
  });
});

describe("requestPath", () => {
  it("is the path as written, without query or fragment, and / when empty", () => {
    expect(requestPath(def())).toBe("/v1/items/{{input:id}}");
    expect(requestPath(def({ url: "https://api.example.com/a/b?x={{key:K}}#f" }))).toBe("/a/b");
    expect(requestPath(def({ url: "https://api.example.com" }))).toBe("/");
    expect(requestPath(def({ url: "https://api.example.com?x=1" }))).toBe("/");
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
