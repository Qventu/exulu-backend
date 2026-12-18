import { createHash } from "node:crypto";
import type { RequestDefinition, RequestMethod } from "./schema";

/** Thrown for a definition or an input that cannot be turned into a request. Never carries a key value. */
export class RequestTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestTemplateError";
  }
}

export type RenderedRequest = {
  method: RequestMethod;
  url: string;
  headers: Record<string, string>;
  body?: string;
};

export type Placeholder = { kind: "input" | "key"; name: string };

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const INPUT_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const parsePlaceholder = (inner: string): Placeholder | null => {
  const colon = inner.indexOf(":");
  if (colon < 0) return null;
  const kind = inner.slice(0, colon);
  const name = inner.slice(colon + 1);
  if (kind === "input" && INPUT_NAME.test(name)) return { kind, name };
  if (kind === "key" && KEY_NAME.test(name)) return { kind, name };
  return null;
};

/** The placeholders of one template, in order. Any other `{{…}}` (or an unclosed `{{`) throws, naming it. */
export const placeholdersOf = (template: string): Placeholder[] => {
  const found: Placeholder[] = [];
  for (const m of template.matchAll(PLACEHOLDER)) {
    const parsed = parsePlaceholder(m[1]!);
    if (!parsed) throw new RequestTemplateError(`unknown placeholder "${m[0]}"; use {{input:name}} or {{key:NAME}}`);
    found.push(parsed);
  }
  const rest = template.replace(PLACEHOLDER, "");
  const open = rest.indexOf("{{");
  if (open >= 0) {
    throw new RequestTemplateError(`unclosed placeholder "${rest.slice(open, open + 24)}"`);
  }
  return found;
};

/** Replaces each placeholder in one pass: inserted text is never scanned again. */
const fill = (template: string, resolve: (p: Placeholder) => string): string => {
  placeholdersOf(template);
  return template.replace(PLACEHOLDER, (_m, inner: string) => resolve(parsePlaceholder(inner)!));
};

/** Lower-case ASCII dotted host with an optional port: what the schema accepts as the URL's authority. */
export const STRICT_AUTHORITY = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/;
const RENDER_AUTHORITY = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:\d{1,5})?$/;

/** scheme+authority, path template and query template of a request URL. */
const splitUrl = (url: string) => {
  if (/[^\x21-\x7e]/.test(url) || url.includes("\\")) {
    throw new RequestTemplateError("the url must be plain ASCII without spaces, backslashes or control characters");
  }
  const m = /^https:\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?$/.exec(url);
  if (!m) throw new RequestTemplateError("the url must be https and must not contain a fragment");
  const authority = m[1]!;
  if (authority.includes("{{")) throw new RequestTemplateError("the url must not contain a placeholder before the path");
  if (!RENDER_AUTHORITY.test(authority)) throw new RequestTemplateError("the url must name a plain dotted host name");
  const path = m[2] || "/";
  // The parser must read the written path as written (no dot segments or other rewriting).
  if (urlOf(`https://${authority}${path}`.replace(PLACEHOLDER, "x")).pathname !== path.replace(PLACEHOLDER, "x")) {
    throw new RequestTemplateError("the url path is not written in its plain form");
  }
  return { authority, path, query: m[3] };
};

const urlOf = (template: string): URL => {
  try {
    return new URL(template.replace(PLACEHOLDER, "x"));
  } catch {
    throw new RequestTemplateError("the url is not a valid address");
  }
};

/**
 * The URL's path as written in the definition: placeholders unrendered, no query string or
 * fragment ("/" when empty). Safe to show and to audit: it can carry no input or key value.
 */
export const requestPath = (def: Pick<RequestDefinition, "url">): string =>
  /^https:\/\/[^/?#]*([^?#]*)/.exec(def.url)?.[1] || "/";

/** The lower-cased host name the definition calls. */
export const requestHost = (def: RequestDefinition): string => urlOf(def.url).hostname.toLowerCase();

/** Names of the keys the definition places in its URL query, headers and query values; sorted, unique. */
export const requestKeyNames = (def: RequestDefinition): string[] => {
  const names = new Set<string>();
  for (const t of [def.url, ...Object.values(def.headers), ...Object.values(def.query)]) {
    for (const p of placeholdersOf(t)) if (p.kind === "key") names.add(p.name);
  }
  return [...names].sort();
};

/** JSON with object keys sorted at every level (array order is kept). */
const canonicalJson = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
};

const sortedEntries = (o: Record<string, string>) => Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * sha256 over method, URL, headers, query, body template and changesData (keys sorted at
 * every level). The body is included because on RPC-style endpoints it decides what the
 * call does, so a changed body needs a new review.
 */
export const fingerprintRequest = (def: RequestDefinition): string => {
  const canonical = JSON.stringify({
    ...(def.body !== undefined ? { body: canonicalJson(def.body) } : {}),
    changesData: def.changesData,
    headers: sortedEntries(def.headers),
    method: def.method,
    query: sortedEntries(def.query),
    url: def.url,
  });
  return createHash("sha256").update(canonical).digest("hex");
};

/**
 * Turns a definition plus a caller's inputs and the stored keys into the request to send.
 * Inputs are data only: percent-encoded in the path and query, a JSON string inside a JSON
 * body, verbatim in a text body or a header (a line break there is refused). Keys are
 * resolved only in header values and query values.
 */
export const renderRequest = (
  def: RequestDefinition,
  inputs: Record<string, string>,
  keys: Record<string, string>,
  /** Names of the declared optional inputs: when absent they render empty (or drop a `query:` entry). */
  optional: string[] = [],
): RenderedRequest => {
  const given = (name: string): string | undefined => {
    const v = Object.hasOwn(inputs, name) ? inputs[name] : undefined;
    return typeof v === "string" ? v : undefined;
  };
  const absentOptional = (name: string) => given(name) === undefined && optional.includes(name);
  const input = (name: string): string => {
    const v = given(name);
    if (v === undefined) {
      if (optional.includes(name)) return "";
      throw new RequestTemplateError(`missing input "${name}"`);
    }
    return v;
  };
  const key = (name: string): string => {
    const v = Object.hasOwn(keys, name) ? keys[name] : undefined;
    if (typeof v !== "string") throw new RequestTemplateError(`missing key "${name}"`);
    return v;
  };
  const keyNotAllowed = (name: string, where: string): never => {
    throw new RequestTemplateError(`the key "${name}" is not allowed in ${where}`);
  };
  const nonEmpty = (name: string): string => {
    const v = input(name);
    if (v === "") throw new RequestTemplateError(`the input "${name}" is empty and is used in the url path`);
    return v;
  };
  /** Raw values (headers, query:). */
  const raw = (t: string) => fill(t, (p) => (p.kind === "input" ? input(p.name) : key(p.name)));
  /** Percent-encoded values (URL path and the URL's own query). */
  const encoded = (t: string, where: string, allowKey: boolean) =>
    fill(t, (p) =>
      p.kind === "input"
        ? encodeURIComponent(where === "the url path" ? nonEmpty(p.name) : input(p.name))
        : allowKey
          ? encodeURIComponent(key(p.name))
          : keyNotAllowed(p.name, where),
    );

  const { authority, path, query } = splitUrl(def.url);
  const renderedPath = encoded(path, "the url path", false);
  for (const segment of renderedPath.split("/")) {
    const s = segment.toLowerCase();
    if (s === "." || s === ".." || s === "%2e" || s === "%2e%2e" || s === ".%2e" || s === "%2e.") {
      throw new RequestTemplateError("an input would make the url path climb or stay (\".\" or \"..\")");
    }
  }
  const queryParts: string[] = [];
  if (query) queryParts.push(encoded(query, "the url query", true));
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(def.query)) {
    if (name.includes("{{")) throw new RequestTemplateError("a query name must not contain a placeholder");
    if (placeholdersOf(value).some((p) => p.kind === "input" && absentOptional(p.name))) continue;
    params.append(name, raw(value));
  }
  if (params.size) queryParts.push(params.toString());
  const url = `https://${authority}${renderedPath}${queryParts.length ? `?${queryParts.join("&")}` : ""}`;

  let checkedHost: string;
  try {
    const checked = new URL(url);
    if (checked.protocol !== "https:" || checked.username || checked.password) throw new Error();
    checkedHost = checked.host;
  } catch {
    throw new RequestTemplateError("the rendered url is not a valid address");
  }
  if (checkedHost !== authority.toLowerCase()) {
    throw new RequestTemplateError("the rendered url does not point at the declared host");
  }

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(def.headers)) {
    if (name.includes("{{")) throw new RequestTemplateError("a header name must not contain a placeholder");
    for (const p of placeholdersOf(value)) {
      if (p.kind === "input" && absentOptional(p.name)) {
        throw new RequestTemplateError(`the header "${name}" uses the optional input "${p.name}", which is absent`);
      }
    }
    const rendered = raw(value);
    if (/[^\t\x20-\x7e\x80-\xff]/.test(rendered)) {
      throw new RequestTemplateError(`the value of the header "${name}" contains a character that is not allowed`);
    }
    headers[name] = rendered;
  }

  const out: RenderedRequest = { method: def.method, url, headers };
  if (def.body !== undefined) {
    const noKey = (p: Placeholder) => (p.kind === "input" ? input(p.name) : keyNotAllowed(p.name, "the body"));
    if (typeof def.body === "string") {
      out.body = fill(def.body, noKey);
    } else {
      const walk = (v: unknown): unknown => {
        if (typeof v === "string") return fill(v, noKey);
        if (Array.isArray(v)) return v.map(walk);
        if (v !== null && typeof v === "object") {
          return Object.fromEntries(
            Object.entries(v).map(([k, x]) => {
              if (k.includes("{{")) throw new RequestTemplateError("a body field name must not contain a placeholder");
              return [k, walk(x)];
            }),
          );
        }
        return v;
      };
      out.body = JSON.stringify(walk(def.body));
      if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/json";
      }
    }
  }
  return out;
};
