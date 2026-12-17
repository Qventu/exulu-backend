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

/** scheme+authority, path template and query template of a request URL. */
const splitUrl = (url: string) => {
  const m = /^https:\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?$/.exec(url);
  if (!m) throw new RequestTemplateError("the url must be https and must not contain a fragment");
  const authority = m[1]!;
  if (authority.includes("{{")) throw new RequestTemplateError("the url must not contain a placeholder before the path");
  return { authority, path: m[2] || "/", query: m[3] };
};

const urlOf = (template: string): URL => {
  try {
    return new URL(template.replace(PLACEHOLDER, "x"));
  } catch {
    throw new RequestTemplateError("the url is not a valid address");
  }
};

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

const sortedEntries = (o: Record<string, string>) => Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * sha256 over method, URL, headers, query and changesData (keys sorted). The body is left
 * out on purpose: it carries no key and no host, so a body change needs no new approval.
 */
export const fingerprintRequest = (def: RequestDefinition): string => {
  const canonical = JSON.stringify({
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
): RenderedRequest => {
  const input = (name: string): string => {
    const v = Object.hasOwn(inputs, name) ? inputs[name] : undefined;
    if (typeof v !== "string") throw new RequestTemplateError(`missing input "${name}"`);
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
  /** Raw values (headers, query:). */
  const raw = (t: string) => fill(t, (p) => (p.kind === "input" ? input(p.name) : key(p.name)));
  /** Percent-encoded values (URL path and the URL's own query). */
  const encoded = (t: string, where: string, allowKey: boolean) =>
    fill(t, (p) =>
      p.kind === "input"
        ? encodeURIComponent(input(p.name))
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
    params.append(name, raw(value));
  }
  if (params.size) queryParts.push(params.toString());
  const url = `https://${authority}${renderedPath}${queryParts.length ? `?${queryParts.join("&")}` : ""}`;

  const checked = new URL(url);
  if (checked.protocol !== "https:" || checked.host !== new URL(`https://${authority}/`).host || checked.username || checked.password) {
    throw new RequestTemplateError("the rendered url does not point at the declared host");
  }

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(def.headers)) {
    if (name.includes("{{")) throw new RequestTemplateError("a header name must not contain a placeholder");
    const rendered = raw(value);
    if (/[\r\n\0]/.test(rendered)) {
      throw new RequestTemplateError(`the value of the header "${name}" contains a line break`);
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
