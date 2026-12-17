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
};

export type RequestImpl = (target: {
  url: URL;
  address: string;
  family: 4 | 6;
  signal: AbortSignal;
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
const USER_AGENT = "Mozilla/5.0 (compatible; PageReader/1.0)";

/** Connects to an address that was already checked; the URL's host name stays in Host and TLS. */
export const defaultRequestImpl: RequestImpl = ({ url, address, family, signal }) =>
  new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const req = client.request(
      url,
      {
        method: "GET",
        signal,
        agent: false, // no pooled sockets: each request connects to the checked address
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,text/plain;q=0.9,*/*;q=0.1", "Accept-Encoding": "identity" },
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
    req.end();
  });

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
  } = {},
): Promise<GuardedResponse> => {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const requestImpl = opts.requestImpl ?? defaultRequestImpl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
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
      const response = await bounded(requestImpl({ url: current, address: target.address, family: target.family, signal: controller.signal }));
      const location = response.headers["location"];
      if (REDIRECT_STATUSES.has(response.status) && location) {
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
      };
    }
  } catch (error) {
    if (error instanceof BlockedAddressError || error instanceof GuardedFetchError) throw error;
    if (controller.signal.aborted) throw new GuardedFetchError("The page took too long to respond.");
    if (error instanceof Error && error.message === ADDRESS_NOT_FOUND_MESSAGE) {
      throw new GuardedFetchError(error.message);
    }
    throw new GuardedFetchError("The page could not be loaded.");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
};
