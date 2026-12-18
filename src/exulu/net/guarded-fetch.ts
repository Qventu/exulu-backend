import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import { pipeline } from "node:stream";
import { ADDRESS_NOT_FOUND_MESSAGE, BlockedAddressError, resolvePublicAddress, type AddressLookup } from "./public-address";

export type GuardedResponse = {
  finalUrl: string;
  status: number;
  contentType: string;
  body: Buffer;
  truncated: boolean;
  /** Headers of the final response, names lower-cased. */
  headers: Record<string, string>;
  /** Set when a redirect was answered and not followed; `status` is then the 3xx status. */
  redirectedTo?: string;
};

export type RequestImpl = (target: {
  url: URL;
  address: string;
  family: 4 | 6;
  signal: AbortSignal;
  method: string;
  headers: Record<string, string>;
  body?: string;
}) => Promise<{ status: number; headers: Record<string, string>; body: AsyncIterable<Buffer> }>;

export class GuardedFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardedFetchError";
  }
}

const DEFAULT_MAX_BYTES = 2_097_152;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** The fetch sets these itself; a caller's value is dropped. */
const IGNORED_CALLER_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection"]);
const METHOD_PATTERN = /^[A-Za-z]+$/;
const USER_AGENT = "Mozilla/5.0 (compatible; PageReader/1.0)";
const STOPPED_MESSAGE = "The request was stopped.";

/** Connects to an address that was already checked; the URL's host name stays in Host and TLS. */
export const defaultRequestImpl: RequestImpl = ({ url, address, family, signal, method, headers: callerHeaders, body: requestBody }) =>
  new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    // Caller headers replace the defaults by name; Host and Content-Length are always ours.
    const sent = new Map<string, [string, string]>();
    const put = (name: string, value: string) => sent.set(name.toLowerCase(), [name, value]);
    put("User-Agent", USER_AGENT);
    put("Accept", "text/html,text/plain;q=0.9,*/*;q=0.1");
    for (const [name, value] of Object.entries(callerHeaders ?? {})) {
      if (!IGNORED_CALLER_HEADERS.has(name.toLowerCase())) put(name, value);
    }
    put("Accept-Encoding", "identity");
    if (requestBody !== undefined) put("Content-Length", String(Buffer.byteLength(requestBody)));
    const req = client.request(
      url,
      {
        method: method ?? "GET",
        signal,
        agent: false, // no pooled sockets: each request connects to the checked address
        headers: Object.fromEntries(sent.values()),
        // Pin the connection to the checked address so a second DNS answer cannot be used.
        lookup: (_host, options, callback) => {
          if (options && (options as { all?: boolean }).all) {
            (callback as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address, family }]);
          } else {
            (callback as (e: null, a: string, f: number) => void)(null, address, family);
          }
        },
      },
      (res) => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(", ") : value;
        }
        const encoding = (headers["content-encoding"] ?? "").trim().toLowerCase();
        let stream: AsyncIterable<Buffer> = res;
        const decoder =
          encoding === "gzip" || encoding === "x-gzip" ? zlib.createGunzip()
          : encoding === "deflate" ? zlib.createInflate()
          : encoding === "br" ? zlib.createBrotliDecompress()
          : undefined;
        if (decoder) {
          // pipeline (not pipe) so a destroyed or aborted response also ends the decoder
          pipeline(res, decoder, () => {});
          stream = decoder;
        }
        resolve({ status: res.statusCode ?? 0, headers, body: stream });
      },
    );
    req.on("error", reject);
    if (requestBody !== undefined) req.write(requestBody);
    req.end();
  });

const lowerHeaders = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

const discard = async (body: AsyncIterable<Buffer>) => {
  try {
    await body[Symbol.asyncIterator]().return?.();
  } catch {
    // the connection is dropped either way
  }
};

const readCapped = async (body: AsyncIterable<Buffer>, maxBytes: number) => {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  for await (const chunk of body) {
    const room = maxBytes - size;
    if (chunk.length > room) {
      if (room > 0) chunks.push(chunk.subarray(0, room));
      truncated = true;
      break; // leaving the loop destroys the stream
    }
    chunks.push(chunk);
    size += chunk.length;
  }
  return { body: Buffer.concat(chunks), truncated };
};

export const guardedFetch = async (
  url: string,
  opts: {
    maxBytes?: number;
    timeoutMs?: number;
    maxRedirects?: number;
    lookup?: AddressLookup;
    requestImpl?: RequestImpl;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    /** Default true. When false, a 3xx answer is returned with `redirectedTo` instead of being followed. */
    followRedirects?: boolean;
    /** The caller's stop (a stopped chat): aborts the whole call like the timeout does. */
    signal?: AbortSignal;
  } = {},
): Promise<GuardedResponse> => {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const requestImpl = opts.requestImpl ?? defaultRequestImpl;
  const method = (opts.method ?? "GET").toUpperCase();
  if (!METHOD_PATTERN.test(method)) throw new GuardedFetchError("This request method is not allowed.");
  const callerHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(opts.headers ?? {})) {
    if (!name || /[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      throw new GuardedFetchError("A request header is not valid.");
    }
    if (!IGNORED_CALLER_HEADERS.has(name.toLowerCase())) callerHeaders[name] = value;
  }
  // A body or a caller header (an Authorization header, say) must never travel to a redirect target.
  const mayFollow =
    (opts.followRedirects ?? true) &&
    (method === "GET" || method === "HEAD") &&
    opts.body === undefined &&
    Object.keys(opts.headers ?? {}).length === 0;
  if (opts.signal?.aborted) throw new GuardedFetchError(STOPPED_MESSAGE);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let stopped = false;
  const onStop = () => {
    stopped = true;
    controller.abort();
  };
  opts.signal?.addEventListener("abort", onStop, { once: true });
  // Rejects when the whole-call timeout fires, whatever the awaited work is doing.
  const timedOut = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
  });
  timedOut.catch(() => {});
  const bounded = <T>(work: Promise<T>): Promise<T> => Promise.race([work, timedOut]);

  const parse = (text: string): URL => {
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      throw new GuardedFetchError("This is not a valid web address.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new GuardedFetchError("Only http and https addresses can be read.");
    }
    if (parsed.username || parsed.password) {
      throw new GuardedFetchError("Addresses that contain a user name or password cannot be read.");
    }
    return parsed;
  };

  try {
    let current = parse(url);
    for (let hops = 0; ; hops++) {
      const target = await bounded(resolvePublicAddress(current.hostname, opts.lookup));
      const response = await bounded(
        requestImpl({
          url: current,
          address: target.address,
          family: target.family,
          signal: controller.signal,
          method,
          headers: callerHeaders,
          body: opts.body,
        }),
      );
      const location = response.headers["location"];
      const isRedirect = REDIRECT_STATUSES.has(response.status) && location !== undefined && location !== "";
      if (isRedirect && !mayFollow) {
        const { body, truncated } = await bounded(readCapped(response.body, maxBytes));
        let redirectedTo = location;
        try {
          redirectedTo = new URL(redirectedTo, current).toString();
        } catch {
          // an unparsable Location is passed on as it came
        }
        return {
          finalUrl: current.toString(),
          status: response.status,
          contentType: response.headers["content-type"] ?? "",
          body,
          truncated,
          headers: lowerHeaders(response.headers),
          redirectedTo,
        };
      }
      if (isRedirect) {
        await discard(response.body);
        if (hops >= maxRedirects) throw new GuardedFetchError("The page redirected too many times.");
        try {
          current = parse(new URL(location, current).toString());
        } catch (error) {
          if (error instanceof GuardedFetchError) throw error;
          throw new GuardedFetchError("The page redirected to an invalid address.");
        }
        continue;
      }
      const { body, truncated } = await bounded(readCapped(response.body, maxBytes));
      return {
        finalUrl: current.toString(),
        status: response.status,
        contentType: response.headers["content-type"] ?? "",
        body,
        truncated,
        headers: lowerHeaders(response.headers),
      };
    }
  } catch (error) {
    if (error instanceof BlockedAddressError || error instanceof GuardedFetchError) throw error;
    if (stopped) throw new GuardedFetchError(STOPPED_MESSAGE);
    if (controller.signal.aborted) throw new GuardedFetchError("The page took too long to respond.");
    if (error instanceof Error && error.message === ADDRESS_NOT_FOUND_MESSAGE) {
      throw new GuardedFetchError(error.message);
    }
    throw new GuardedFetchError("The page could not be loaded.");
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onStop);
    controller.abort();
  }
};
