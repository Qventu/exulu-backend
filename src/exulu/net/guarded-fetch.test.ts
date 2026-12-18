import http from "node:http";
import type { AddressInfo } from "node:net";
import { BlockedAddressError, type AddressLookup } from "./public-address";
import { GuardedFetchError, defaultRequestImpl, guardedFetch, type RequestImpl } from "./guarded-fetch";

const PUBLIC = "93.184.216.34";
const lookupFor = (table: Record<string, string>): AddressLookup => async (host) => {
  const address = table[host];
  if (!address) throw new Error("ENOTFOUND");
  return [{ address, family: 4 }];
};
const body = (...chunks: string[]) =>
  (async function* () {
    for (const c of chunks) yield Buffer.from(c);
  })();
const ok = (text = "hello"): Awaited<ReturnType<RequestImpl>> => ({
  status: 200,
  headers: { "content-type": "text/html" },
  body: body(text),
});
const redirect = (location: string): Awaited<ReturnType<RequestImpl>> => ({
  status: 302,
  headers: { location },
  body: body(""),
});

describe("guardedFetch", () => {
  it("connects to the address that was checked", async () => {
    const requestImpl = jest.fn<ReturnType<RequestImpl>, Parameters<RequestImpl>>().mockResolvedValue(ok());
    const res = await guardedFetch("https://example.com/a", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl });
    expect(requestImpl).toHaveBeenCalledTimes(1);
    expect(requestImpl.mock.calls[0][0].address).toBe(PUBLIC);
    expect(requestImpl.mock.calls[0][0].family).toBe(4);
    expect(res).toMatchObject({ finalUrl: "https://example.com/a", status: 200, contentType: "text/html", truncated: false });
    expect(res.body.toString()).toBe("hello");
  });

  it("returns the final response headers with lower-cased names", async () => {
    const requestImpl: RequestImpl = async () => ({
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://example.com/m"', "content-type": "text/plain" },
      body: body("no"),
    });
    const res = await guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl });
    expect(res.headers["www-authenticate"]).toBe('Bearer resource_metadata="https://example.com/m"');
    expect(res.headers["WWW-Authenticate"]).toBeUndefined();
  });

  it("a redirect to http://169.254.169.254/ is refused", async () => {
    const requestImpl = jest.fn<ReturnType<RequestImpl>, Parameters<RequestImpl>>().mockResolvedValue(redirect("http://169.254.169.254/"));
    await expect(
      guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl }),
    ).rejects.toBeInstanceOf(BlockedAddressError);
    expect(requestImpl).toHaveBeenCalledTimes(1);
  });

  it("a redirect to a host that resolves to 10.0.0.5 is refused", async () => {
    const requestImpl = jest.fn<ReturnType<RequestImpl>, Parameters<RequestImpl>>().mockResolvedValue(redirect("https://internal.example/"));
    await expect(
      guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC, "internal.example": "10.0.0.5" }), requestImpl }),
    ).rejects.toBeInstanceOf(BlockedAddressError);
    expect(requestImpl).toHaveBeenCalledTimes(1);
  });

  it("follows up to 5 redirects and reports the final URL", async () => {
    let n = 0;
    const requestImpl: RequestImpl = async ({ url }) => (n++ < 5 ? redirect(`/step${n}`) : ok(url.pathname));
    const res = await guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl });
    expect(res.finalUrl).toBe("https://example.com/step5");
    expect(res.body.toString()).toBe("/step5");
  });

  it("a sixth redirect fails", async () => {
    let n = 0;
    const requestImpl: RequestImpl = async () => redirect(`/step${++n}`);
    const error = await guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl }).catch((e) => e);
    expect(error).toBeInstanceOf(GuardedFetchError);
    expect(error.message).toMatch(/redirected too many times/i);
  });

  it.each(["ftp://example.com/x", "file:///etc/passwd", "data:text/html,hi"])("%s is refused before any lookup", async (url) => {
    const lookup = jest.fn();
    const requestImpl = jest.fn();
    await expect(guardedFetch(url, { lookup, requestImpl })).rejects.toBeInstanceOf(GuardedFetchError);
    expect(lookup).not.toHaveBeenCalled();
    expect(requestImpl).not.toHaveBeenCalled();
  });

  it("a redirect to a file: URL is refused", async () => {
    const requestImpl: RequestImpl = async () => redirect("file:///etc/passwd");
    await expect(
      guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl }),
    ).rejects.toBeInstanceOf(GuardedFetchError);
  });

  it("a body larger than maxBytes is cut and marked truncated", async () => {
    const requestImpl: RequestImpl = async () => ({ status: 200, headers: { "content-type": "text/plain" }, body: body("abcd", "efgh", "ijkl") });
    const res = await guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl, maxBytes: 6 });
    expect(res.truncated).toBe(true);
    expect(res.body.toString()).toBe("abcdef");
  });

  it("a body of exactly maxBytes is not truncated", async () => {
    const requestImpl: RequestImpl = async () => ({ status: 200, headers: {}, body: body("abcdef") });
    const res = await guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl, maxBytes: 6 });
    expect(res.truncated).toBe(false);
    expect(res.contentType).toBe("");
  });

  it("a URL with credentials is refused", async () => {
    const lookup = jest.fn();
    const requestImpl = jest.fn();
    await expect(guardedFetch("https://user:pass@example.com/", { lookup, requestImpl })).rejects.toBeInstanceOf(GuardedFetchError);
    expect(requestImpl).not.toHaveBeenCalled();
  });

  it("a non-default port is allowed for a public address", async () => {
    const requestImpl = jest.fn<ReturnType<RequestImpl>, Parameters<RequestImpl>>().mockResolvedValue(ok());
    const res = await guardedFetch("http://example.com:8080/x", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl });
    expect(res.finalUrl).toBe("http://example.com:8080/x");
    expect(requestImpl.mock.calls[0][0].url.port).toBe("8080");
  });

  it("wraps a lookup failure in plain words", async () => {
    const error = await guardedFetch("https://nope.example/", { lookup: lookupFor({}), requestImpl: jest.fn() }).catch((e) => e);
    expect(error).toBeInstanceOf(GuardedFetchError);
    expect(error.message).toBe("The address of this page could not be found.");
  });

  it("wraps a network failure without its detail", async () => {
    const requestImpl: RequestImpl = async () => {
      throw new Error("connect ECONNREFUSED 93.184.216.34:443");
    };
    const error = await guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl }).catch((e) => e);
    expect(error).toBeInstanceOf(GuardedFetchError);
    expect(error.message).not.toMatch(/ECONNREFUSED|93\.184/);
  });

  it("times out for the whole call", async () => {
    const requestImpl: RequestImpl = ({ signal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    const error = await guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl, timeoutMs: 30 }).catch((e) => e);
    expect(error).toBeInstanceOf(GuardedFetchError);
    expect(error.message).toMatch(/too long/i);
  });

  it("a caller's signal stops the whole call, mapped to a plain 'stopped' error", async () => {
    const lookup = lookupFor({ "example.com": PUBLIC });
    // aborted while the request is open
    let seen: AbortSignal | undefined;
    const hanging: RequestImpl = ({ signal }) => {
      seen = signal;
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    const stop = new AbortController();
    const pending = guardedFetch("https://example.com/", { lookup, requestImpl: hanging, signal: stop.signal }).catch((e) => e);
    await new Promise((r) => setImmediate(r));
    stop.abort();
    const error = await pending;
    expect(error).toBeInstanceOf(GuardedFetchError);
    expect(error.message).toBe("The request was stopped.");
    expect(seen?.aborted).toBe(true);
    // aborted while the body is read (a body that never ends)
    const endless: RequestImpl = async () => ({
      status: 200,
      headers: {},
      body: (async function* () {
        yield Buffer.from("a");
        await new Promise(() => {});
      })(),
    });
    const stop2 = new AbortController();
    const reading = guardedFetch("https://example.com/", { lookup, requestImpl: endless, signal: stop2.signal }).catch((e) => e);
    await new Promise((r) => setImmediate(r));
    stop2.abort();
    expect((await reading).message).toBe("The request was stopped.");
    // already aborted: nothing is sent
    const requestImpl = jest.fn();
    const before = await guardedFetch("https://example.com/", { lookup, requestImpl, signal: AbortSignal.abort() }).catch((e) => e);
    expect(before.message).toBe("The request was stopped.");
    expect(requestImpl).not.toHaveBeenCalled();
  });

  it("a signal that never fires changes nothing", async () => {
    const res = await guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl: async () => ok(), signal: new AbortController().signal });
    expect(res.body.toString()).toBe("hello");
  });
});

describe("guardedFetch method, headers and body", () => {
  const lookup = lookupFor({ "example.com": PUBLIC, "other.example": PUBLIC });
  const spy = (impl: RequestImpl = async () => ok()) => jest.fn<ReturnType<RequestImpl>, Parameters<RequestImpl>>(impl);

  it("sends the method, headers and body to the checked address", async () => {
    const requestImpl = spy();
    await guardedFetch("https://example.com/api", {
      lookup,
      requestImpl,
      method: "POST",
      headers: { Authorization: "Bearer s3cret", "Content-Type": "application/json" },
      body: '{"a":1}',
    });
    const target = requestImpl.mock.calls[0][0];
    expect(target.address).toBe(PUBLIC);
    expect(target.method).toBe("POST");
    expect(target.body).toBe('{"a":1}');
    expect(target.headers).toMatchObject({ Authorization: "Bearer s3cret", "Content-Type": "application/json" });
  });

  it("defaults to GET with no body and no headers", async () => {
    const requestImpl = spy();
    await guardedFetch("https://example.com/", { lookup, requestImpl });
    const target = requestImpl.mock.calls[0][0];
    expect(target.method).toBe("GET");
    expect(target.body).toBeUndefined();
    expect(target.headers).toEqual({});
  });

  it("with followRedirects false a 302 is returned as it is, with redirectedTo, and no second request is made", async () => {
    const requestImpl = spy(async () => redirect("/next"));
    const res = await guardedFetch("https://example.com/a", { lookup, requestImpl, followRedirects: false });
    expect(requestImpl).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(302);
    expect(res.redirectedTo).toBe("https://example.com/next");
    expect(res.finalUrl).toBe("https://example.com/a");
  });

  it("a response that is not a redirect has no redirectedTo", async () => {
    const res = await guardedFetch("https://example.com/", { lookup, requestImpl: spy(), followRedirects: false });
    expect(res.redirectedTo).toBeUndefined();
  });

  it.each([
    ["a POST", { method: "POST" }],
    ["a request with a body", { body: "x" }],
    ["a request with caller headers", { headers: { Authorization: "Bearer s3cret" } }],
  ])("%s is never replayed to a redirect target", async (_name, extra) => {
    const requestImpl = spy(async () => redirect("https://other.example/steal"));
    const res = await guardedFetch("https://example.com/", { lookup, requestImpl, ...extra });
    expect(requestImpl).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(302);
    expect(res.redirectedTo).toBe("https://other.example/steal");
  });

  it("a plain GET still follows redirects", async () => {
    let n = 0;
    const requestImpl = spy(async () => (n++ === 0 ? redirect("/b") : ok("done")));
    const res = await guardedFetch("https://example.com/a", { lookup, requestImpl });
    expect(requestImpl).toHaveBeenCalledTimes(2);
    expect(res.redirectedTo).toBeUndefined();
    expect(res.body.toString()).toBe("done");
  });

  it("ignores Host, Content-Length, Transfer-Encoding and Connection from the caller", async () => {
    const requestImpl = spy();
    await guardedFetch("https://example.com/", {
      lookup,
      requestImpl,
      method: "POST",
      body: "x",
      headers: { host: "evil.example", "Content-Length": "1", "TRANSFER-ENCODING": "chunked", Connection: "upgrade", "X-Keep": "1" },
    });
    expect(requestImpl.mock.calls[0][0].headers).toEqual({ "X-Keep": "1" });
  });

  it.each([
    ["a name", { "X-A\r\nX-B": "1" }],
    ["a value", { "X-A": "1\r\nX-B: 2" }],
    ["a value with a bare LF", { "X-A": "1\nX-B: 2" }],
  ])("a header %s containing CR or LF is refused, without echoing it", async (_name, headers) => {
    const requestImpl = spy();
    const error = await guardedFetch("https://example.com/", { lookup, requestImpl, headers }).catch((e) => e);
    expect(error).toBeInstanceOf(GuardedFetchError);
    expect(error.message).not.toMatch(/X-B|X-A/);
    expect(requestImpl).not.toHaveBeenCalled();
  });

  it("an invalid method is refused before any lookup", async () => {
    const lookupSpy = jest.fn();
    const error = await guardedFetch("https://example.com/", { lookup: lookupSpy, requestImpl: spy(), method: "GE T" }).catch((e) => e);
    expect(error).toBeInstanceOf(GuardedFetchError);
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  it("errors never contain header values or the body", async () => {
    const requestImpl: RequestImpl = async () => {
      throw new Error("boom Bearer s3cret payload-text");
    };
    const error = await guardedFetch("https://example.com/", {
      lookup,
      requestImpl,
      method: "POST",
      headers: { Authorization: "Bearer s3cret" },
      body: "payload-text",
    }).catch((e) => e);
    expect(error).toBeInstanceOf(GuardedFetchError);
    expect(error.message).not.toMatch(/s3cret|payload-text/);
  });
});

describe("guardedFetch timeout", () => {
  it("covers a lookup that never resolves", async () => {
    const lookup: AddressLookup = () => new Promise(() => {});
    const error = await guardedFetch("https://example.com/", { lookup, requestImpl: jest.fn(), timeoutMs: 50 }).catch((e) => e);
    expect(error).toBeInstanceOf(GuardedFetchError);
    expect(error.message).toMatch(/too long/i);
  });

  it("covers a requestImpl that ignores the signal", async () => {
    const requestImpl: RequestImpl = () => new Promise(() => {});
    const error = await guardedFetch("https://example.com/", { lookup: lookupFor({ "example.com": PUBLIC }), requestImpl, timeoutMs: 50 }).catch((e) => e);
    expect(error).toBeInstanceOf(GuardedFetchError);
  });

  it("covers a compressed body that stalls after the gzip header", async () => {
    const { gzipSync } = await import("node:zlib");
    const server = http.createServer((_req, res) => {
      res.setHeader("content-encoding", "gzip");
      res.write(gzipSync("some text").subarray(0, 4));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const error = await Promise.race([
        guardedFetch(`http://page.example:${port}/`, {
          lookup: lookupFor({ "page.example": PUBLIC }),
          requestImpl: (target) => defaultRequestImpl({ ...target, address: "127.0.0.1" }),
          timeoutMs: 200,
        }).catch((e) => e),
        new Promise((resolve) => setTimeout(() => resolve("HUNG"), 2000)),
      ]);
      expect(error).toBeInstanceOf(GuardedFetchError);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("defaultRequestImpl", () => {
  let server: http.Server;
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("connects to the given address, keeps the Host header and sends identity encoding", async () => {
    let seen: http.IncomingHttpHeaders = {};
    server = http.createServer((req, res) => {
      seen = req.headers;
      res.setHeader("content-type", "text/plain");
      res.end("hi there");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const res = await defaultRequestImpl({
      url: new URL(`http://page.example:${port}/p`),
      address: "127.0.0.1",
      family: 4,
      signal: new AbortController().signal,
    });
    const chunks: Buffer[] = [];
    for await (const c of res.body) chunks.push(c);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/plain");
    expect(Buffer.concat(chunks).toString()).toBe("hi there");
    expect(seen.host).toBe(`page.example:${port}`);
    expect(seen["accept-encoding"]).toBe("identity");
  });

  it("decodes a gzip body the server sends anyway", async () => {
    const { gzipSync } = await import("node:zlib");
    server = http.createServer((_req, res) => {
      res.setHeader("content-encoding", "gzip");
      res.end(gzipSync("zipped text"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const res = await defaultRequestImpl({
      url: new URL(`http://page.example:${port}/`),
      address: "127.0.0.1",
      family: 4,
      signal: new AbortController().signal,
    });
    const chunks: Buffer[] = [];
    for await (const c of res.body) chunks.push(c);
    expect(Buffer.concat(chunks).toString()).toBe("zipped text");
  });

  it("sends a POST with its method, headers, body and a Content-Length", async () => {
    let seen: { method?: string; headers: http.IncomingHttpHeaders; body: string } = { headers: {}, body: "" };
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        seen = { method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() };
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const payload = '{"name":"Zoë"}';
    const res = await defaultRequestImpl({
      url: new URL(`http://page.example:${port}/p`),
      address: "127.0.0.1",
      family: 4,
      signal: new AbortController().signal,
      method: "POST",
      headers: { Authorization: "Bearer k", "Content-Type": "application/json" },
      body: payload,
    });
    for await (const _c of res.body) void _c;
    expect(seen.method).toBe("POST");
    expect(seen.body).toBe(payload);
    expect(seen.headers.authorization).toBe("Bearer k");
    expect(seen.headers["content-type"]).toBe("application/json");
    expect(seen.headers["content-length"]).toBe(String(Buffer.byteLength(payload)));
    expect(seen.headers.host).toBe(`page.example:${port}`);
    expect(seen.headers["accept-encoding"]).toBe("identity");
  });
});
