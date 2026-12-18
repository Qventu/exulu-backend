import CryptoJS from "crypto-js";
import { BlockedAddressError } from "@SRC/exulu/net/public-address";
import { GuardedFetchError } from "@SRC/exulu/net/guarded-fetch";
import { sendRequestAction, shapeAnswer, type SkillRequestAuditEvent } from "./request-sender";
import { fingerprintRequest } from "./request";
import { REQUEST_HOSTS_KEY } from "./approvals";
import type { RequestDefinition, SkillAction } from "./schema";

const KEY = "sk-live-Abc123/+=xyz?&";
const NOW = "2026-12-17T10:00:00.000Z";

const requestDef = (over: Partial<RequestDefinition> = {}): RequestDefinition => ({
  method: "GET",
  url: "https://api.example.com/v1/items",
  headers: { Authorization: "Bearer {{key:EXAMPLE_TOKEN}}" },
  query: { q: "{{input:term}}" },
  changesData: false,
  ...over,
});

const action = (over: Partial<Extract<SkillAction, { kind: "request" }>> = {}, def = requestDef()) =>
  ({
    kind: "request",
    description: "d",
    request: def,
    result: { maxChars: 8000 },
    timeoutSeconds: 12,
    inputs: { term: { type: "text", required: true } },
    ...over,
  }) as Extract<SkillAction, { kind: "request" }>;

type World = {
  hosts?: string[];
  variables?: any[];
  approvals?: unknown;
};

const stamp = { by: "1", at: NOW };
const approvalsFor = (def: RequestDefinition, keys: string[] = ["EXAMPLE_TOKEN"], fingerprint = fingerprintRequest(def)) => ({
  actions: { lookup: { fingerprint, approved: stamp, keys: Object.fromEntries(keys.map((k) => [k, stamp])) } },
});

const cipher = (v: string) => CryptoJS.AES.encrypt(v, process.env.NEXTAUTH_SECRET as string).toString();

const makeDb = (w: World) => {
  const selected: string[][] = [];
  const variables = w.variables ?? [{ name: "EXAMPLE_TOKEN", value: cipher(KEY), encrypted: true, allow_skill_access: false }];
  const from = (table: string) => {
    let criteria: Record<string, unknown> = {};
    let inNames: string[] | undefined;
    const rows = () =>
      table === "variables"
        ? variables.filter((r) => (inNames ? inNames.includes(r.name) : Object.entries(criteria).every(([k, v]) => r[k] === v)))
        : table === "platform_configurations"
          ? [{ config_key: REQUEST_HOSTS_KEY, config_value: JSON.stringify({ hosts: (w.hosts ?? ["api.example.com"]).map((h) => ({ host: h, ...stamp })) }) }]
          : [];
    const b: any = {
      where: (c: any) => ((criteria = c), b),
      whereIn: (_col: string, names: string[]) => ((inNames = names), b),
      select: (...cols: string[]) => (selected.push(cols), b),
      first: async () => rows()[0],
      then: (res: any, rej: any) => Promise.resolve(rows()).then(res, rej),
    };
    return b;
  };
  return { db: { from } as any, selected };
};

const answer = (body: string, over: Record<string, unknown> = {}) => ({
  finalUrl: "https://api.example.com/v1/items",
  status: 200,
  contentType: "application/json",
  body: Buffer.from(body),
  truncated: false,
  ...over,
});

const run = (over: { world?: World; act?: ReturnType<typeof action>; fetchImpl?: any; inputs?: Record<string, string>; audit?: (e: SkillRequestAuditEvent) => void } = {}) => {
  const act = over.act ?? action();
  const world = { approvals: approvalsFor(act.request), ...over.world };
  const { db, selected } = makeDb(world);
  const fetchImpl = over.fetchImpl ?? jest.fn(async () => answer('{"ok":true}'));
  const promise = sendRequestAction({
    db,
    skill: { id: "sk-1", name: "Search", version: 3, request_approvals: world.approvals },
    actionName: "lookup",
    action: act,
    inputs: over.inputs ?? { term: "pump" },
    user: { id: 7 } as any,
    agent: { id: "ag-1", name: "A" },
    fetchImpl,
    audit: over.audit,
  });
  return { promise, fetchImpl, selected };
};

beforeAll(() => {
  process.env.NEXTAUTH_SECRET = "test-secret";
});

const expectNoKey = (v: unknown) => {
  const s = JSON.stringify(v);
  expect(s).not.toContain(KEY);
  expect(s).not.toContain(Buffer.from(KEY).toString("base64"));
  expect(s).not.toContain(encodeURIComponent(KEY));
};

describe("sendRequestAction", () => {
  it("a ready action sends the rendered request and returns the shaped answer", async () => {
    const { promise, fetchImpl } = run();
    const out = await promise;
    expect(out).toEqual({ ok: true, status: 200, text: '{"ok":true}', truncated: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.example.com/v1/items?q=pump");
    expect(opts.method).toBe("GET");
    expect(opts.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(opts.followRedirects).toBe(false);
    expect(opts.timeoutMs).toBe(12000);
    expect(opts.maxBytes).toBe(2 * 1024 * 1024);
    expectNoKey(out);
  });

  it("an unapproved host, a changed definition, an ungranted key and an unstored key each answer waiting with a message naming what is missing, and send nothing", async () => {
    const cases: [string, World, RegExp[]][] = [
      ["host", { hosts: [] }, [/api\.example\.com/, /super admin/]],
      ["changed", { approvals: approvalsFor(requestDef(), ["EXAMPLE_TOKEN"], "old-fingerprint") }, [/was changed and needs a new review/]],
      ["never reviewed", { approvals: { actions: {} } }, [/has not been reviewed yet/]],
      ["ungranted", { approvals: approvalsFor(requestDef(), []) }, [/The key EXAMPLE_TOKEN has not been granted to this action; a person who may manage keys can grant it\./]],
      ["unstored", { variables: [] }, [/The key EXAMPLE_TOKEN has not been stored yet\./]],
    ];
    for (const [, world, patterns] of cases) {
      const { promise, fetchImpl } = run({ world });
      const out = await promise;
      expect(out.ok).toBe(false);
      if (out.ok) throw new Error("unreachable");
      expect(out.reason).toBe("waiting");
      for (const p of patterns) expect(out.message).toMatch(p);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("joins several waiting reasons with a space", async () => {
    const { promise } = run({ world: { hosts: [], variables: [] } });
    const out: any = await promise;
    expect(out.message).toBe(
      "The address api.example.com has not been approved for this instance yet; a super admin can approve it. The key EXAMPLE_TOKEN has not been stored yet.",
    );
  });

  it("an answer that echoes the key has it replaced, also base64- and percent-encoded", async () => {
    const echo = [KEY, Buffer.from(KEY).toString("base64"), Buffer.from(KEY).toString("base64url"), encodeURIComponent(KEY)].join(" | ");
    const { promise } = run({ fetchImpl: jest.fn(async () => answer(echo, { contentType: "text/plain" })) });
    const out: any = await promise;
    expect(out.ok).toBe(true);
    expect(out.text).toBe(Array(4).fill("[key removed]").join(" | "));
    expectNoKey(out);
  });

  it("scrubs a short key and runs before the cut so a cut cannot leave half a key", async () => {
    const short = "abc123";
    const { promise } = run({
      world: { variables: [{ name: "EXAMPLE_TOKEN", value: short, encrypted: false }] },
      act: action({ result: { maxChars: 9 } }),
      fetchImpl: jest.fn(async () => answer(`xxxx${short}yyyy`, { contentType: "text/plain" })),
    });
    const out: any = await promise;
    expect(out.text).toBe("xxxx[key ");
    expect(out.truncated).toBe(true);
    expect(out.text).not.toContain("abc");
  });

  it("a 404 from the service is returned as status 404 with its text", async () => {
    const { promise } = run({ fetchImpl: jest.fn(async () => answer('{"error":"no such item"}', { status: 404 })) });
    expect(await promise).toEqual({ ok: true, status: 404, text: '{"error":"no such item"}', truncated: false });
  });

  it("a redirect is blocked", async () => {
    const { promise } = run({ fetchImpl: jest.fn(async () => answer("", { status: 302, redirectedTo: "https://evil.example.net/?k=1" })) });
    const out: any = await promise;
    expect(out).toEqual({ ok: false, reason: "blocked", message: "The service answered with a redirect, which is not followed." });
  });

  it("a blocked address is blocked, a timeout is failed", async () => {
    const blocked: any = await run({ fetchImpl: jest.fn(async () => { throw new BlockedAddressError(); }) }).promise;
    expect(blocked.reason).toBe("blocked");
    expect(blocked.message).toBe("This address is not on the public internet and cannot be read.");
    const timeout: any = await run({ fetchImpl: jest.fn(async () => { throw new GuardedFetchError("The page took too long to respond."); }) }).promise;
    expect(timeout.ok).toBe(false);
    expect(timeout.reason).toBe("failed");
    expect(timeout.message).toMatch(/too long/);
  });

  it("binary content is failed naming the type", async () => {
    const out: any = await run({ fetchImpl: jest.fn(async () => answer("PK", { contentType: "application/zip; charset=x" })) }).promise;
    expect(out.ok).toBe(false);
    expect(out.reason).toBe("failed");
    expect(out.message).toContain("application/zip");
  });

  it("a thrown fetch error whose message contains the key does not leak it", async () => {
    const out = await run({ fetchImpl: jest.fn(async () => { throw new Error(`boom ${KEY} ${Buffer.from(KEY).toString("base64")}`); }) }).promise;
    expect(out.ok).toBe(false);
    expectNoKey(out);
    const guarded = await run({ fetchImpl: jest.fn(async () => { throw new GuardedFetchError(`odd ${KEY}`); }) }).promise;
    expectNoKey(guarded);
  });

  it("a missing required input answers bad_input and sends nothing", async () => {
    const { promise, fetchImpl } = run({ inputs: {} });
    const out: any = await promise;
    expect(out.reason).toBe("bad_input");
    expect(out.message).toContain("term");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a JSON answer without fields has an echoed key removed however the encoder escaped it", async () => {
    for (const [secret, escaped] of [
      ["ab/cd+efgh12", "ab\\/cd+efgh12"],
      ["ab&cd<efgh12>", "ab\\u0026cd\\u003cefgh12\\u003e"],
    ] as const) {
      const { promise } = run({
        world: { variables: [{ name: "EXAMPLE_TOKEN", value: secret, encrypted: false }] },
        fetchImpl: jest.fn(async () => answer(`{"echo":"x ${escaped} y","${escaped}":1}`)),
      });
      const out: any = await promise;
      expect(out.ok).toBe(true);
      expect(out.text).toContain("[key removed]");
      expect(out.text).not.toContain("efgh12");
      expect(out.text).not.toContain(escaped);
    }
  });

  it("a content type that reflects the key (as is, lower-cased or behind a long prefix) is never named in the refusal", async () => {
    const reflected = `application/${KEY.toLowerCase()}-x`;
    for (const ct of [reflected, `x/${KEY}`, `${"a".repeat(150)}${KEY}/y`]) {
      const out: any = await run({ fetchImpl: jest.fn(async () => answer("PK", { contentType: ct })) }).promise;
      expect(out.reason).toBe("failed");
      expect(out.message).toContain("an unsupported type");
      expect(out.message.toLowerCase()).not.toContain(KEY.toLowerCase().slice(0, 8));
      expectNoKey(out);
    }
  });

  it("a JSON answer nothing was removed from is passed on byte-identical; with an echoed escaped key it is scrubbed", async () => {
    const plain = '{"id":12345678901234567890,"price":1.0,"a":1,"a":2}';
    const same: any = await run({ fetchImpl: jest.fn(async () => answer(plain)) }).promise;
    expect(same.text).toBe(plain);
    const secret = "ab/cd+efgh12";
    const world = { variables: [{ name: "EXAMPLE_TOKEN", value: secret, encrypted: false }] };
    const echoed: any = await run({ world, fetchImpl: jest.fn(async () => answer('{"id":1,"e":"ab\\/cd+efgh12"}')) }).promise;
    expect(echoed.text).not.toContain("efgh12");
    expect(echoed.text).toContain("[key removed]");
  });

  it("sends its own Accept and a neutral User-Agent, never the page reader's; a declared Accept or User-Agent wins", async () => {
    const { promise, fetchImpl } = run();
    await promise;
    const headers = fetchImpl.mock.calls[0][1].headers;
    expect(headers.Accept).toBe("application/json, text/plain;q=0.9");
    expect(headers["User-Agent"]).toMatch(/\S/);
    expect(headers["User-Agent"]).not.toMatch(/Mozilla|PageReader/);
    const def = requestDef({ headers: { Authorization: "Bearer {{key:EXAMPLE_TOKEN}}", accept: "application/vnd.api+json", "user-agent": "my-app/2" } });
    const own = run({ act: action({}, def) });
    await own.promise;
    const sent = own.fetchImpl.mock.calls[0][1].headers;
    expect(sent.accept).toBe("application/vnd.api+json");
    expect(sent["user-agent"]).toBe("my-app/2");
    expect(Object.keys(sent).filter((k) => k.toLowerCase() === "accept")).toHaveLength(1);
    expect(Object.keys(sent).filter((k) => k.toLowerCase() === "user-agent")).toHaveLength(1);
  });

  it("passes the caller's stop signal to the fetch, and a stopped call answers failed in plain words", async () => {
    const stop = new AbortController();
    const fetchImpl = jest.fn(async () => {
      throw new GuardedFetchError("The request was stopped.");
    });
    const act = action();
    const { db } = makeDb({ approvals: approvalsFor(act.request) });
    const out: any = await sendRequestAction({
      db,
      skill: { id: "sk-1", name: "Search", version: 3, request_approvals: approvalsFor(act.request) },
      actionName: "lookup",
      action: act,
      inputs: { term: "pump" },
      fetchImpl: fetchImpl as any,
      signal: stop.signal,
    });
    expect((fetchImpl.mock.calls[0] as any)[1].signal).toBe(stop.signal);
    expect(out).toEqual({ ok: false, reason: "failed", message: "The request was stopped." });
  });

  it("xml is refused, text/xml stays allowed", async () => {
    const xml: any = await run({ fetchImpl: jest.fn(async () => answer("<a/>", { contentType: "application/xml" })) }).promise;
    expect(xml.reason).toBe("failed");
    expect(xml.message).toContain("application/xml");
    const plus: any = await run({ fetchImpl: jest.fn(async () => answer("<a/>", { contentType: "application/atom+xml" })) }).promise;
    expect(plus.reason).toBe("failed");
    const text: any = await run({ fetchImpl: jest.fn(async () => answer("<a/>", { contentType: "text/xml" })) }).promise;
    expect(text.ok).toBe(true);
  });

  it("scrubs the form-encoded key (space as +) and lower-case percent hex", () => {
    const secret = "ab c~d!e'f(g)h/i";
    const form = new URLSearchParams({ k: secret }).toString().slice(2);
    expect(form).toContain("+");
    const lower = encodeURIComponent(secret).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    const out = shapeAnswer(Buffer.from(`${form} | ${lower}`), "text/plain", { maxChars: 500 }, [secret]);
    expect(out.text).toBe("[key removed] | [key removed]");
  });

  it("a key with spaces is removed in its form-encoded spelling", () => {
    const out = shapeAnswer(Buffer.from("x a+b+c y"), "text/plain", { maxChars: 100 }, ["a b c"]);
    expect(out.text).toBe("x [key removed] y");
  });

  it("every refusal is audited with its reason and nothing else", async () => {
    const cases: [World, string][] = [
      [{ hosts: [] }, "waiting"],
      [{ variables: [{ name: "EXAMPLE_TOKEN", value: "not-a-cipher", encrypted: true }] }, "missing_key"],
    ];
    for (const [world, reason] of cases) {
      const events: SkillRequestAuditEvent[] = [];
      await run({ world, audit: (e) => events.push(e) }).promise;
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        skill: { id: "sk-1", name: "Search", version: 3 },
        action: "lookup",
        method: "GET",
        host: "api.example.com",
        path: "/v1/items",
        reason,
        durationMs: expect.any(Number),
        userId: 7,
        agentId: "ag-1",
      });
    }
    const bad: SkillRequestAuditEvent[] = [];
    await run({ inputs: {}, audit: (e) => bad.push(e) }).promise;
    expect(bad[0]!.reason).toBe("bad_input");
    const blocked: SkillRequestAuditEvent[] = [];
    await run({ fetchImpl: jest.fn(async () => { throw new BlockedAddressError(); }), audit: (e) => blocked.push(e) }).promise;
    expect(blocked).toHaveLength(1);
    expect(blocked[0]!.reason).toBe("blocked");
    expect(blocked[0]!.httpStatus).toBeUndefined();
    const redirect: SkillRequestAuditEvent[] = [];
    await run({ fetchImpl: jest.fn(async () => answer("", { status: 302, redirectedTo: "https://x.example.net/" })), audit: (e) => redirect.push(e) }).promise;
    expect(redirect[0]).toMatchObject({ httpStatus: 302, reason: "blocked" });
  });

  it("a key row that cannot be decrypted answers missing_key without details", async () => {
    const out: any = await run({ world: { variables: [{ name: "EXAMPLE_TOKEN", value: "not-a-cipher", encrypted: true }] } }).promise;
    expect(out.ok).toBe(false);
    expect(out.reason).toBe("missing_key");
    expect(out.message).toContain("EXAMPLE_TOKEN");
  });

  it("the audit event carries only the allowed fields and no query string", async () => {
    const events: SkillRequestAuditEvent[] = [];
    await run({ audit: (e) => events.push(e) }).promise;
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      skill: { id: "sk-1", name: "Search", version: 3 },
      action: "lookup",
      method: "GET",
      host: "api.example.com",
      path: "/v1/items",
      httpStatus: 200,
      durationMs: expect.any(Number),
      userId: 7,
      agentId: "ag-1",
    });
    expectNoKey(events);
  });

  it("the audit path is the template's literal path, also after rendering, never an input value", async () => {
    const def = requestDef({ url: "https://api.example.com/v1/people/{{input:term}}", query: {} });
    const act = action({}, def);
    const sent: SkillRequestAuditEvent[] = [];
    await run({ act, inputs: { term: "anna@example.org" }, audit: (e) => sent.push(e) }).promise;
    expect(sent[0]!.path).toBe("/v1/people/{{input:term}}");
    const refused: SkillRequestAuditEvent[] = [];
    await run({
      act,
      inputs: { term: "anna@example.org" },
      fetchImpl: jest.fn(async () => answer("", { status: 302, redirectedTo: "https://x.example.net/" })),
      audit: (e) => refused.push(e),
    }).promise;
    expect(refused[0]!.path).toBe("/v1/people/{{input:term}}");
    expect(JSON.stringify([sent, refused])).not.toContain("anna");
  });

  it("an audit callback that throws does not fail the call", async () => {
    const out = await run({ audit: () => { throw new Error("sink down"); } }).promise;
    expect(out.ok).toBe(true);
  });

  it("never reads allow_skill_access: a variable with the switch on but no grant is refused", async () => {
    const { promise, fetchImpl, selected } = run({
      world: {
        approvals: approvalsFor(requestDef(), []),
        variables: [{ name: "EXAMPLE_TOKEN", value: cipher(KEY), encrypted: true, allow_skill_access: true }],
      },
    });
    const out: any = await promise;
    expect(out.reason).toBe("waiting");
    expect(fetchImpl).not.toHaveBeenCalled();
    // and when it does send, the column is not selected
    const ok = run();
    await ok.promise;
    expect(ok.selected.flat()).not.toContain("allow_skill_access");
    expect(selected.flat()).not.toContain("allow_skill_access");
  });

  it("a plain (not encrypted) variable holds its value as is", async () => {
    const { promise, fetchImpl } = run({ world: { variables: [{ name: "EXAMPLE_TOKEN", value: "plain-token-value", encrypted: false }] } });
    await promise;
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe("Bearer plain-token-value");
  });
});

describe("shapeAnswer", () => {
  it("fields keeps a 20-digit id (and any number whose text would change) exactly, as a JSON string", () => {
    const body = Buffer.from('{"items":[{"id":12345678901234567890,"n":9007199254740993,"price":1.0,"small":42,"f":0.5,"name":"x"}],"total":2}');
    const out = shapeAnswer(body, "application/json", { maxChars: 1000, fields: ["items.id", "items.n", "items.price", "items.small", "items.f"] }, []);
    expect(JSON.parse(out.text)).toEqual({ items: [{ id: "12345678901234567890", n: "9007199254740993", price: "1.0", small: 42, f: 0.5 }] });
    expect(out.text).toContain('"12345678901234567890"');
  });

  it("the re-serialisation after a scrub keeps big ids exact too", () => {
    const secret = "ab/cd+efgh12";
    const body = Buffer.from('{"id":12345678901234567890,"e":"ab\\/cd+efgh12","k":3}');
    const out = shapeAnswer(body, "application/json", { maxChars: 1000 }, [secret]);
    expect(out.text).toContain("[key removed]");
    expect(JSON.parse(out.text)).toEqual({ id: "12345678901234567890", e: "[key removed]", k: 3 });
  });

  const json = (o: unknown) => Buffer.from(JSON.stringify(o));
  it("fields keeps only the listed paths", () => {
    const body = json({ a: { b: 1, c: 2 }, d: 3, list: [{ id: 1, x: 9 }, { id: 2, x: 8 }] });
    const out = shapeAnswer(body, "application/json", { maxChars: 1000, fields: ["a.b", "list.id", "nope.x"] }, []);
    expect(JSON.parse(out.text)).toEqual({ a: { b: 1 }, list: [{ id: 1 }, { id: 2 }] });
  });
  it("fields on a non-JSON or unparsable answer returns the text, not an error", () => {
    expect(shapeAnswer(Buffer.from("hello"), "text/plain", { maxChars: 100, fields: ["a"] }, []).text).toBe("hello");
    expect(shapeAnswer(Buffer.from("{oops"), "application/json", { maxChars: 100, fields: ["a"] }, []).text).toBe("{oops");
  });
  it("max_chars cuts and marks truncated", () => {
    const out = shapeAnswer(Buffer.from("abcdefghij"), "text/plain", { maxChars: 4 }, []);
    expect(out).toEqual({ text: "abcd", truncated: true });
    expect(shapeAnswer(Buffer.from("abcd"), "text/plain", { maxChars: 4 }, []).truncated).toBe(false);
  });
  it("scrubs a key inside a selected field, also JSON-escaped with a slash", () => {
    const secret = "ab/cd+efgh12";
    const out = shapeAnswer(Buffer.from(`{"a":"x ab\\/cd+efgh12 y","b":"keep"}`), "application/json", { maxChars: 100, fields: ["a"] }, [secret]);
    expect(out.text).not.toContain("efgh12");
    expect(out.text).toContain("[key removed]");
  });
  it("scrubs the JSON-escaped forms in raw text, also JSON nested inside a JSON string", () => {
    const secret = "ab/cd&e<f>ghij1";
    const innerText = '{"k":"ab\\/cd&e<f>ghij1"}'; // a service's own JSON, with the slash escaped
    const nested = JSON.stringify({ inner: innerText });
    const forms = [
      "ab\\/cd&e<f>ghij1",
      "ab/cd\\u0026e\\u003cf\\u003eghij1",
      "ab/cd\\u0026e\\u003Cf\\u003Eghij1",
      "ab\\/cd\\u0026e\\u003cf\\u003eghij1",
    ];
    for (const f of forms) {
      const out = shapeAnswer(Buffer.from(`x ${f} y`), "text/plain", { maxChars: 500 }, [secret]);
      expect(out.text).toBe("x [key removed] y");
    }
    const out = shapeAnswer(Buffer.from(nested), "application/json", { maxChars: 500 }, [secret]);
    expect(out.text).not.toContain("ghij1");
    // the deep-nesting fallback and the 2 MB cut only ever get the raw scrub
    const raw = shapeAnswer(Buffer.from(`{"inner":${JSON.stringify(innerText)}`), "text/plain", { maxChars: 500 }, [secret]);
    expect(raw.text).not.toContain("ghij1");
  });

  it("matches percent-encoded hex digits in any case, mixed included, and nothing wider", () => {
    const secret = "a/b:c";
    const out = shapeAnswer(Buffer.from("a%2f%3A c a%2Fb%3ac A%2fB%3aC a%2F%3a"), "text/plain", { maxChars: 500 }, [secret]);
    expect(out.text).toBe("a%2f%3A c [key removed] A%2fB%3aC a%2F%3a");
  });

  it("the cut never splits a surrogate pair", () => {
    const out = shapeAnswer(Buffer.from("ab😀cd"), "text/plain", { maxChars: 3 }, []);
    expect(out.text).toBe("ab");
  });
  it("reports a read-limit truncation of the body through the flag it is given", () => {
    expect(shapeAnswer(Buffer.from("abc"), "text/plain", { maxChars: 10 }, [], true).truncated).toBe(true);
  });
});
