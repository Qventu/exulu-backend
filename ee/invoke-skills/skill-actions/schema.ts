import { parse } from "yaml";
import { z } from "zod";
import { placeholdersOf, RequestTemplateError, STRICT_AUTHORITY } from "./request";

export type ActionInput =
  | { type: "item"; context: string; fields?: string[]; description?: string }
  | {
      type: "items";
      context: string;
      fields?: string[];
      where?: Record<string, unknown>;
      description?: string;
    }
  | { type: "text"; required: boolean; description?: string };

export type RequestMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type RequestDefinition = {
  method: RequestMethod;
  /** Template; scheme, host and port are literal text. */
  url: string;
  /** Header values are templates. */
  headers: Record<string, string>;
  /** Query values are templates. */
  query: Record<string, string>;
  /** A JSON structure with string templates, or one string template. */
  body?: unknown;
  changesData: boolean;
};

export type ResultRules = { maxChars: number; fields?: string[] };

export type SkillAction =
  | {
      kind: "run";
      description: string;
      run: string;
      timeoutSeconds: number;
      inputs: Record<string, ActionInput>;
    }
  | {
      kind: "request";
      description: string;
      request: RequestDefinition;
      result: ResultRules;
      timeoutSeconds: number;
      inputs: Record<string, ActionInput>;
    };

export const ACTIONS_FILE = "actions.yaml";
export const ACTIONS_MAX_BYTES = 64 * 1024;
export const ACTION_INPUT_TYPES = ["item", "items", "text"] as const;

export const MAX_ACTIONS = 20;
const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const nameMessage = "must match ^[a-z][a-z0-9_]{0,39}$";

const inputSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("item"),
    context: z.string().min(1),
    fields: z.array(z.string()).optional(),
    description: z.string().optional(),
  }),
  z.strictObject({
    type: z.literal("items"),
    context: z.string().min(1),
    fields: z.array(z.string()).optional(),
    where: z.record(z.string(), z.unknown()).optional(),
    description: z.string().optional(),
  }),
  z.strictObject({
    type: z.literal("text"),
    required: z.boolean().default(true),
    description: z.string().optional(),
  }),
]);

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "cookie"]);
export const REQUEST_RESULT_DEFAULT_CHARS = 8000;
export const REQUEST_RESULT_MAX_CHARS = 40000;
const DEFAULT_TIMEOUT = { run: 60, request: 30 };
const MAX_TIMEOUT = { run: 300, request: 60 };

const requestSchema = z.strictObject({
  method: z.enum(METHODS),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).default({}),
  query: z.record(z.string(), z.string()).default({}),
  body: z.unknown().optional(),
  changes_data: z.boolean().optional(),
});

const resultSchema = z.strictObject({
  max_chars: z.number().int().min(1).max(REQUEST_RESULT_MAX_CHARS).default(REQUEST_RESULT_DEFAULT_CHARS),
  fields: z
    .array(z.string().regex(/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/, "must be a dotted path such as a.b.c"))
    .optional(),
});

const rawActionSchema = z.strictObject({
  description: z.string().min(1),
  run: z.string().min(1).optional(),
  request: requestSchema.optional(),
  result: resultSchema.optional(),
  timeout_seconds: z.number().int().min(1).optional(),
  inputs: z.record(z.string().regex(NAME, nameMessage), inputSchema).default({}),
});

type RawAction = z.infer<typeof rawActionSchema>;

/** Collects the placeholders of a template; a malformed one becomes an issue at `path`. */
const placeholdersAt = (t: string, path: (string | number)[], ctx: z.RefinementCtx) => {
  try {
    return placeholdersOf(t);
  } catch (e) {
    ctx.addIssue({ code: "custom", path, message: e instanceof RequestTemplateError ? e.message : String(e) });
    return [];
  }
};

const checkJsonBody = (
  value: unknown,
  path: (string | number)[],
  check: (template: string, path: (string | number)[]) => void,
  ctx: z.RefinementCtx,
) => {
  if (typeof value === "string") return check(value, path);
  if (value === null || typeof value === "number" || typeof value === "boolean") return;
  if (Array.isArray(value)) return value.forEach((v, i) => checkJsonBody(v, [...path, i], check, ctx));
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k.includes("{{")) {
        ctx.addIssue({ code: "custom", path: [...path, k], message: "a field name must not contain a placeholder" });
      }
      checkJsonBody(v, [...path, k], check, ctx);
    }
    return;
  }
  ctx.addIssue({ code: "custom", path, message: "the body must be JSON (text, numbers, booleans, lists and objects)" });
};

const validateRequest = (a: RawAction, request: NonNullable<RawAction["request"]>, ctx: z.RefinementCtx) => {
  const at = (...p: (string | number)[]) => ["request", ...p];
  const checkTemplate = (
    template: string,
    path: (string | number)[],
    keysAllowed: boolean,
    where: string,
  ) => {
    for (const p of placeholdersAt(template, path, ctx)) {
      if (p.kind === "key" && !keysAllowed) {
        ctx.addIssue({ code: "custom", path, message: `{{key:${p.name}}} is not allowed in ${where}` });
      } else if (p.kind === "input") {
        const input = Object.hasOwn(a.inputs, p.name) ? a.inputs[p.name] : undefined;
        if (input && input.type === "text" && where === "a header value" && input.required === false) {
          ctx.addIssue({
            code: "custom",
            path,
            message: `{{input:${p.name}}} is used in a header, so the input must be required`,
          });
        }
        if (input && input.type === "text" && where === "the url path" && input.required === false) {
          ctx.addIssue({
            code: "custom",
            path,
            message: `{{input:${p.name}}} is used in the url path, so the input must be required`,
          });
        }
        if (!input || input.type !== "text") {
          ctx.addIssue({
            code: "custom",
            path,
            message: `{{input:${p.name}}} must name a declared text input of this action`,
          });
        }
      }
    }
  };

  // URL: https, literal scheme + host + port, no credentials, no wildcard, no IP literal.
  const url = request.url;
  const m = /^(https:)\/\/([^/?#]*)/.exec(url);
  if (/[^\x21-\x7e]/.test(url) || url.includes("\\")) {
    ctx.addIssue({
      code: "custom",
      path: at("url"),
      message: "must be plain ASCII without spaces, backslashes or control characters",
    });
  } else if (!m) {
    ctx.addIssue({ code: "custom", path: at("url"), message: "must start with https:// and name a host" });
  } else if (m[2] === "") {
    ctx.addIssue({ code: "custom", path: at("url"), message: "must name a host" });
  } else if (m[2]!.includes("{{")) {
    ctx.addIssue({ code: "custom", path: at("url"), message: "scheme, host and port must be literal (no placeholder before the path)" });
  } else if (url.includes("#")) {
    ctx.addIssue({ code: "custom", path: at("url"), message: "must not contain a #fragment" });
  } else if (!STRICT_AUTHORITY.test(m[2]!) && !m[2]!.includes("@") && !m[2]!.includes("*")) {
    ctx.addIssue({
      code: "custom",
      path: at("url"),
      message: "the host must be lower-case letters, digits, hyphens and dots, with at least one dot, no trailing dot",
    });
  } else if (m[2]!.includes("@")) {
    ctx.addIssue({ code: "custom", path: at("url"), message: "must not contain user:password@" });
  } else if (m[2]!.includes("*")) {
    ctx.addIssue({ code: "custom", path: at("url"), message: "wildcard hosts are not allowed" });
  } else {
    let parsed: URL | null = null;
    try {
      parsed = new URL(url.replace(/\{\{[^{}]*\}\}/g, "x"));
      if (parsed.host !== m[2]) {
        ctx.addIssue({
          code: "custom",
          path: at("url"),
          message: m[2]!.endsWith(":443") ? "leave out the default port :443" : "the host is not written in its plain form",
        });
        parsed = null;
      }
    } catch {
      ctx.addIssue({ code: "custom", path: at("url"), message: "is not a valid address" });
    }
    if (parsed) {
      const host = parsed.hostname;
      if (!host || parsed.protocol !== "https:") {
        ctx.addIssue({ code: "custom", path: at("url"), message: "must be https and name a host" });
      } else if (host.startsWith("[") || /^[0-9.]+$/.test(host)) {
        ctx.addIssue({ code: "custom", path: at("url"), message: "must name a host, not an IP address" });
      } else {
        const rest = url.slice(m[0].length);
        const q = rest.indexOf("?");
        const pathPart = q < 0 ? rest : rest.slice(0, q);
        if (parsed.pathname !== (pathPart.replace(/\{\{[^{}]*\}\}/g, "x") || "/")) {
          ctx.addIssue({ code: "custom", path: at("url"), message: "the url path is not written in its plain form (dot segments or characters the parser rewrites)" });
        }
        if (pathPart.split("/").some((seg) => /^(\.|%2e){1,2}$/i.test(seg))) {
          ctx.addIssue({ code: "custom", path: at("url"), message: 'the url path must not contain "." or ".." segments' });
        }
        checkTemplate(pathPart, at("url"), false, "the url path");
        if (q >= 0) {
          const qs = rest.slice(q + 1);
          for (const pair of qs.split("&")) {
            if (pair.split("=")[0]!.includes("{{")) {
              ctx.addIssue({ code: "custom", path: at("url"), message: "a query name in the url must not contain a placeholder" });
            }
          }
          checkTemplate(qs, at("url"), true, "the url");
        }
      }
    }
  }

  const seen = new Set<string>();
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (!HEADER_NAME.test(name)) {
      ctx.addIssue({ code: "custom", path: at("headers", name), message: "is not a valid header name" });
    } else if (FORBIDDEN_HEADERS.has(lower)) {
      ctx.addIssue({ code: "custom", path: at("headers", name), message: "is set (or refused) by the platform and cannot be declared" });
    } else if (seen.has(lower)) {
      ctx.addIssue({ code: "custom", path: at("headers", name), message: "is declared twice" });
    }
    seen.add(lower);
    checkTemplate(value, at("headers", name), true, "a header value");
  }
  for (const [name, value] of Object.entries(request.query)) {
    if (name.includes("{{")) {
      ctx.addIssue({ code: "custom", path: at("query", name), message: "a query name must not contain a placeholder" });
    }
    checkTemplate(value, at("query", name), true, "a query value");
  }
  if (request.body !== undefined && request.method === "GET") {
    ctx.addIssue({ code: "custom", path: at("body"), message: "a GET must not have a body" });
  }
  if (request.body !== undefined) {
    checkJsonBody(request.body, at("body"), (t, path) => checkTemplate(t, path, false, "the body"), ctx);
  }

  // changes_data: GET never, PUT/PATCH/DELETE always, POST by default (author may declare false).
  if (request.method === "GET" && request.changes_data === true) {
    ctx.addIssue({ code: "custom", path: at("changes_data"), message: "a GET never changes data" });
  }
  if (["PUT", "PATCH", "DELETE"].includes(request.method) && request.changes_data === false) {
    ctx.addIssue({ code: "custom", path: at("changes_data"), message: `${request.method} always changes data` });
  }
  for (const [name, input] of Object.entries(a.inputs)) {
    if (input.type !== "text") {
      ctx.addIssue({ code: "custom", path: ["inputs", name], message: "a request action takes text inputs only" });
    }
  }
};

const actionSchema = rawActionSchema
  .superRefine((a, ctx) => {
    if ((a.run === undefined) === (a.request === undefined)) {
      ctx.addIssue({ code: "custom", path: [], message: "an action needs exactly one of run and request" });
      return;
    }
    const kind = a.request ? "request" : "run";
    if (a.timeout_seconds !== undefined && a.timeout_seconds > MAX_TIMEOUT[kind]) {
      ctx.addIssue({
        code: "custom",
        path: ["timeout_seconds"],
        message: `must be at most ${MAX_TIMEOUT[kind]} for a ${kind} action`,
      });
    }
    if (a.request) return validateRequest(a, a.request, ctx);
    if (a.result !== undefined) {
      ctx.addIssue({ code: "custom", path: ["result"], message: "only a request action has a result" });
    }
    if (a.run!.includes("{{key:")) {
      ctx.addIssue({ code: "custom", path: ["run"], message: "a {{key:…}} placeholder is not allowed in a script action" });
    }
  })
  .transform((a): SkillAction => {
    if (a.request) {
      const { method, url, headers, query, body, changes_data } = a.request;
      return {
        kind: "request",
        description: a.description,
        request: {
          method,
          url,
          headers,
          query,
          ...(body !== undefined ? { body } : {}),
          changesData: method === "GET" ? false : method === "POST" ? (changes_data ?? true) : true,
        },
        result: {
          maxChars: a.result?.max_chars ?? REQUEST_RESULT_DEFAULT_CHARS,
          ...(a.result?.fields ? { fields: a.result.fields } : {}),
        },
        timeoutSeconds: a.timeout_seconds ?? DEFAULT_TIMEOUT.request,
        inputs: a.inputs as Record<string, ActionInput>,
      };
    }
    return {
      kind: "run",
      description: a.description,
      run: a.run!,
      timeoutSeconds: a.timeout_seconds ?? DEFAULT_TIMEOUT.run,
      inputs: a.inputs as Record<string, ActionInput>,
    };
  });

const fileSchema = z.strictObject({
  version: z.literal(1),
  actions: z
    .record(z.string().regex(NAME, nameMessage), actionSchema)
    .refine((a) => Object.keys(a).length <= MAX_ACTIONS, {
      message: `at most ${MAX_ACTIONS} actions per skill`,
    }),
});

export const parseActionsYaml = (
  text: string,
): { ok: true; actions: Record<string, SkillAction> } | { ok: false; error: string } => {
  try {
    if (Buffer.byteLength(text, "utf8") > ACTIONS_MAX_BYTES) {
      return { ok: false, error: `${ACTIONS_FILE} exceeds ${ACTIONS_MAX_BYTES} bytes` };
    }
    let raw: unknown;
    try {
      raw = parse(text);
    } catch (e: any) {
      return { ok: false, error: `invalid YAML: ${e?.message ?? String(e)}` };
    }
    const result = fileSchema.safeParse(raw);
    if (!result.success) {
      const issue = result.error.issues[0];
      const path = issue?.path.length ? issue.path.join(".") : "(root)";
      return { ok: false, error: `${path}: ${issue?.message ?? "invalid"}` };
    }
    return { ok: true, actions: result.data.actions };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
};
