import CryptoJS from "crypto-js";
import type { User } from "@EXULU_TYPES/models/user";
import { guardedFetch, GuardedFetchError } from "@SRC/exulu/net/guarded-fetch";
import { BlockedAddressError } from "@SRC/exulu/net/public-address";
import type { AuditSkillRequestInput } from "@SRC/exulu/audit/event";
import { evaluateAction, loadApprovedHosts, parseApprovals, storedKeyNames } from "./approvals";
import { renderRequest, requestHost, requestKeyNames, requestPath, RequestTemplateError } from "./request";
import type { RequestDefinition, ResultRules, SkillAction } from "./schema";

export type SkillRequestAuditEvent = AuditSkillRequestInput;

/**
 * Hands one refusal that happened before anything was sent to the audit sink: the reason
 * code and what the definition says (method, host, the path as written), never an input
 * value. `def` is absent when the definition could not be read. A sink that throws is ignored.
 */
export const auditRefusal = (
  audit: ((event: SkillRequestAuditEvent) => void) | undefined,
  p: {
    skill: { id: string; name: string; version: number };
    actionName: string;
    def?: RequestDefinition;
    reason: NonNullable<SkillRequestAuditEvent["reason"]>;
    user?: User;
    agent?: { id: string };
  },
): void => {
  if (!audit) return;
  let host = "";
  try {
    host = p.def ? requestHost(p.def) : "";
  } catch {
    // a broken definition has no host to name
  }
  try {
    audit({
      skill: { id: p.skill.id, name: p.skill.name, version: p.skill.version },
      action: p.actionName,
      method: p.def?.method ?? "",
      host,
      path: p.def ? requestPath(p.def) : "",
      reason: p.reason,
      durationMs: 0,
      userId: p.user?.id,
      agentId: p.agent?.id,
    });
  } catch {
    // an audit sink must never fail the call
  }
};

export type RequestOutcome =
  | { ok: true; status: number; text: string; truncated: boolean }
  | {
      ok: false;
      reason: "waiting" | "missing_key" | "blocked" | "bad_input" | "failed";
      message: string;
    };

const READ_LIMIT_BYTES = 2 * 1024 * 1024;
/** What a request action asks for unless its definition declares an Accept header: only JSON and text are read. */
const DEFAULT_ACCEPT = "application/json, text/plain;q=0.9";
/** The sender's own User-Agent (not the page reader's browser-like one), unless the definition declares one. */
const DEFAULT_USER_AGENT = "SkillRequest/1.0";

/** The rendered headers plus the sender's defaults for Accept and User-Agent; a declared header (any case) wins. */
const withDefaultHeaders = (headers: Record<string, string>): Record<string, string> => {
  const declared = new Set(Object.keys(headers).map((h) => h.toLowerCase()));
  return {
    ...(declared.has("accept") ? {} : { Accept: DEFAULT_ACCEPT }),
    ...(declared.has("user-agent") ? {} : { "User-Agent": DEFAULT_USER_AGENT }),
    ...headers,
  };
};
const REMOVED = "[key removed]";

const escapeRegExp = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A pattern for a percent-encoded form whose %XX digits may be in any case (mixed included); the rest is literal. */
const percentPattern = (form: string): RegExp =>
  new RegExp(
    form
      .split(/(%[0-9A-Fa-f]{2})/)
      .map((part) =>
        /^%[0-9A-Fa-f]{2}$/.test(part)
          ? "%" + [...part.slice(1)].map((c) => (/[a-f]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c)).join("")
          : escapeRegExp(part),
      )
      .join(""),
    "g",
  );

/** The ways a JSON encoder may write the key inside a string: `/` as `\/`, and `&`, `<`, `>` as `\u00XX`. */
const jsonEscapedForms = (secret: string): string[] => {
  const plain = JSON.stringify(secret).slice(1, -1);
  const slash = (t: string) => t.replace(/\//g, "\\/");
  const html = (t: string, upper: boolean) =>
    t.replace(/[&<>]/g, (c) => {
      const hex = c.charCodeAt(0).toString(16).padStart(4, "0");
      return "\\u" + (upper ? hex.toUpperCase() : hex);
    });
  const out = new Set<string>([plain]);
  for (const upper of [false, true]) {
    out.add(slash(plain));
    out.add(html(plain, upper));
    out.add(slash(html(plain, upper)));
  }
  // JSON written inside a JSON string doubles every backslash again.
  for (const f of [...out]) if (f.includes("\\")) out.add(f.replace(/\\/g, "\\\\"));
  return [...out];
};

/** The literal forms of a secret that are scrubbed: raw, base64, base64url (padded and not), JSON-escaped. */
const literalFormsOf = (secret: string): string[] => {
  const b = Buffer.from(secret, "utf8");
  const b64 = b.toString("base64");
  const b64url = b.toString("base64url");
  return [
    ...new Set([
      secret,
      b64,
      b64.replace(/=+$/, ""),
      b64url,
      b64url + "=".repeat((4 - (b64url.length % 4)) % 4),
      ...jsonEscapedForms(secret),
      // form encoding (space as +) is a literal form even when it holds no %XX
      new URLSearchParams({ k: secret }).toString().slice(2),
    ]),
  ].filter((f) => f.length > 0);
};

/** The percent-encoded forms (URI component and form encoding). */
const percentFormsOf = (secret: string): string[] =>
  [...new Set([encodeURIComponent(secret), new URLSearchParams({ k: secret }).toString().slice(2)])].filter((f) => f.includes("%"));

/** Replaces every form of every secret, longest first. No secret is too short to scrub. */
const scrub = (text: string, secrets: string[]): string => {
  const live = secrets.filter((s) => s.length > 0);
  const forms = [...new Set(live.flatMap(literalFormsOf))].sort((x, y) => y.length - x.length);
  let out = text;
  for (const f of forms) out = out.split(f).join(REMOVED);
  for (const f of new Set(live.flatMap(percentFormsOf))) out = out.replace(percentPattern(f), REMOVED);
  return out;
};

const baseType = (contentType: string): string => contentType.split(";")[0]!.trim().toLowerCase();

const isReadable = (contentType: string): boolean => {
  const type = baseType(contentType);
  return (
    type.startsWith("text/") || type === "application/json" || type.endsWith("+json")
  );
};
const isJson = (contentType: string): boolean => {
  const type = baseType(contentType);
  return type === "application/json" || type.endsWith("+json");
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The part of `value` at a dotted path, keeping the nesting; arrays are walked element by element. */
const pick = (value: unknown, segs: string[]): unknown => {
  if (segs.length === 0) return value;
  if (Array.isArray(value)) {
    const items = value.map((v) => pick(v, segs)).filter((v) => v !== undefined);
    return items.length ? items : undefined;
  }
  if (!isObject(value) || !Object.hasOwn(value, segs[0]!)) return undefined;
  const inner = pick(value[segs[0]!], segs.slice(1));
  return inner === undefined ? undefined : { [segs[0]!]: inner };
};

const merge = (a: unknown, b: unknown): unknown => {
  if (Array.isArray(a) && Array.isArray(b)) return a.map((x, i) => (i < b.length ? merge(x, b[i]) : x));
  if (isObject(a) && isObject(b)) {
    const out: Record<string, unknown> = { ...a };
    for (const [k, v] of Object.entries(b)) {
      Object.defineProperty(out, k, {
        value: Object.hasOwn(out, k) ? merge(out[k], v) : v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return b;
};

const mapStrings = (v: unknown, f: (s: string) => string): unknown => {
  if (typeof v === "string") return f(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [f(k), mapStrings(x, f)]));
  return v;
};

/**
 * JSON.parse reviver (Node 22: the reviver gets each number's source text): a number that
 * would not be written back with the same digits (an integer beyond 2^53, or text such as
 * `1.0`) is kept as its exact source text, a JSON string once re-serialised. Without this
 * an id such as 12345678901234567890 comes back as 12345678901234567000.
 */
const exactNumbers = (_key: string, value: unknown, context?: { source?: string }): unknown => {
  if (typeof value !== "number" || typeof context?.source !== "string") return value;
  const unsafeInteger = Number.isInteger(value) && !Number.isSafeInteger(value);
  return unsafeInteger || String(value) !== context.source ? context.source : value;
};

/**
 * What the model reads. `fields` narrows a JSON answer (an unparsable or non-JSON
 * answer is returned whole). Keys are scrubbed BEFORE the cut, so the cut cannot
 * leave half of one.
 */
export const shapeAnswer = (
  body: Buffer,
  contentType: string,
  rules: ResultRules,
  secrets: string[],
  bodyTruncated = false,
): { text: string; truncated: boolean } => {
  let text = body.toString("utf8");
  const looksJson = isJson(contentType) || /^\s*[{[]/.test(text);
  if (looksJson) {
    try {
      let value: unknown = JSON.parse(text, exactNumbers);
      const narrowed = !!rules.fields?.length && isJson(contentType);
      if (narrowed) {
        let kept: unknown = undefined;
        for (const path of rules.fields ?? []) {
          const part = pick(value, path.split("."));
          if (part !== undefined) kept = kept === undefined ? part : merge(kept, part);
        }
        value = kept ?? {};
      }
      // Scrub the decoded keys and strings, so a JSON escape (\/, \uXXXX) in the raw text cannot hide a key.
      // Without `fields` the original text stays unless something was removed (re-serialising would merge
      // duplicate keys); numbers whose text would change are kept exact as strings (exactNumbers).
      let changed = false;
      const clean = mapStrings(value, (s) => {
        const c = scrub(s, secrets);
        if (c !== s) changed = true;
        return c;
      });
      if (narrowed || changed) text = JSON.stringify(clean);
    } catch {
      // not parsable: the raw text is scrubbed below
    }
  }
  text = scrub(text, secrets);
  let truncated = bodyTruncated;
  if (text.length > rules.maxChars) {
    text = text.slice(0, rules.maxChars);
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    truncated = true;
  }
  return { text, truncated };
};

const fail = (reason: Extract<RequestOutcome, { ok: false }>["reason"], message: string): RequestOutcome => ({
  ok: false,
  reason,
  message,
});

/** Loads and decrypts one stored key. Selects only the columns it needs: the skill-access switch is never read. */
const loadKey = async (db: any, name: string): Promise<string | undefined> => {
  const row = await db.from("variables").where({ name }).select("value", "encrypted").first();
  if (!row || typeof row.value !== "string") return undefined;
  if (!row.encrypted) return row.value === "" ? undefined : row.value;
  try {
    const secret = process.env.NEXTAUTH_SECRET;
    if (!secret) return undefined;
    const value = CryptoJS.AES.decrypt(row.value, secret).toString(CryptoJS.enc.Utf8);
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
};

const waitingMessage = (state: ReturnType<typeof evaluateAction>, hadApproval: boolean): string => {
  const parts: string[] = [];
  if (!state.hostApproved) {
    parts.push(`The address ${state.host} has not been approved for this instance yet; a super admin can approve it.`);
  }
  if (!state.definitionApproved) {
    parts.push(hadApproval ? "This action was changed and needs a new review." : "This action has not been reviewed yet.");
  }
  for (const k of state.keys) {
    // A key grant belongs to an approved definition; until the review, it is not asked for.
    if (state.definitionApproved && !k.granted) {
      parts.push(`The key ${k.name} has not been granted to this action; a person who may manage keys can grant it.`);
    }
    if (!k.stored) parts.push(`The key ${k.name} has not been stored yet.`);
  }
  return parts.join(" ");
};

export const sendRequestAction = async (input: {
  db: any;
  skill: { id: string; name: string; version: number; request_approvals?: unknown };
  actionName: string;
  action: Extract<SkillAction, { kind: "request" }>;
  inputs: Record<string, string>;
  user?: User;
  agent?: { id: string; name?: string };
  fetchImpl?: typeof guardedFetch;
  audit?: (event: SkillRequestAuditEvent) => void;
  /** The tool call's abort signal: a stopped chat stops the call. */
  signal?: AbortSignal;
}): Promise<RequestOutcome> => {
  const { db, skill, actionName, action } = input;
  const def = action.request;
  const secrets: string[] = [];
  const safe = (text: string) => scrub(text, secrets);
  const started = Date.now();
  // What the audit event may say; filled in as the call gets further. The path starts as the
  // template's literal path (placeholders unrendered), so a refusal never carries an input value.
  const meta: { host: string; method: string; path: string; httpStatus?: number } = {
    host: "",
    method: def.method,
    path: requestPath(def),
  };
  try {
    meta.host = requestHost(def);
  } catch {
    // a broken definition is reported below
  }

  const attempt = async (): Promise<RequestOutcome> => {
    try {
      // 1. Approvals
      const approvals = parseApprovals(skill.request_approvals);
      let state: ReturnType<typeof evaluateAction>;
      try {
        const hosts = (await loadApprovedHosts(db)).map((h) => h.host);
        const stored = await storedKeyNames(db, requestKeyNames(def));
        state = evaluateAction(actionName, def, approvals, hosts, stored);
      } catch (e) {
        if (e instanceof RequestTemplateError) return fail("failed", e.message);
        throw e;
      }
      if (!state.ready) {
        return fail("waiting", waitingMessage(state, Object.hasOwn(approvals.actions, actionName)));
      }

      // 2. Keys, at the last moment
      const keys: Record<string, string> = {};
      for (const name of requestKeyNames(def)) {
        const value = await loadKey(db, name);
        if (value === undefined) return fail("missing_key", `The key ${name} could not be read.`);
        keys[name] = value;
        secrets.push(value);
      }

      // 3. Render
      const optional = Object.entries(action.inputs)
        .filter(([, i]) => i.type === "text" && i.required === false)
        .map(([n]) => n);
      let rendered;
      try {
        rendered = renderRequest(def, input.inputs, keys, optional);
      } catch (e) {
        if (e instanceof RequestTemplateError) return fail("bad_input", safe(e.message));
        throw e;
      }

      // 4. Send
      meta.method = rendered.method;
      let response;
      try {
        response = await (input.fetchImpl ?? guardedFetch)(rendered.url, {
          method: rendered.method,
          headers: withDefaultHeaders(rendered.headers),
          body: rendered.body,
          followRedirects: false,
          timeoutMs: action.timeoutSeconds * 1000,
          maxBytes: READ_LIMIT_BYTES,
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (e) {
        if (e instanceof BlockedAddressError) return fail("blocked", safe(e.message));
        if (e instanceof GuardedFetchError) return fail("failed", safe(e.message));
        return fail("failed", "The request could not be sent.");
      }
      meta.httpStatus = response.status;

      // 5. Shape
      if (response.redirectedTo !== undefined) {
        return fail("blocked", "The service answered with a redirect, which is not followed.");
      }
      if (response.body.length > 0 && !isReadable(response.contentType)) {
        // Scrub the whole, unmodified header first; name the type only when what is left is a plain media type.
        const media = safe(response.contentType).split(";")[0]!.trim();
        const type = /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,64}$/i.test(media) ? media : "an unsupported type";
        return fail(
          "failed",
          `The service answered with content of ${type === "an unsupported type" ? type : `type ${type}`}, which cannot be read; only JSON and text are supported.`,
        );
      }
      const shaped = shapeAnswer(response.body, response.contentType, action.result, secrets, response.truncated);
      return { ok: true, status: response.status, text: shaped.text, truncated: shaped.truncated };
    } catch {
      // An unexpected error may carry anything: report none of it.
      return fail("failed", "The request could not be completed.");
    }
  };

  const outcome = await attempt();
  if (input.audit) {
    try {
      input.audit({
        skill: { id: skill.id, name: skill.name, version: skill.version },
        action: actionName,
        method: meta.method,
        host: meta.host,
        path: meta.path,
        httpStatus: meta.httpStatus,
        ...(outcome.ok ? {} : { reason: outcome.reason }),
        durationMs: Date.now() - started,
        userId: input.user?.id,
        agentId: input.agent?.id,
      });
    } catch {
      // an audit sink must never fail the call
    }
  }
  return outcome;
};
