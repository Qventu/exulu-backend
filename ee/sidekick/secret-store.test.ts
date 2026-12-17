import CryptoJS from "crypto-js";

import type { User } from "@EXULU_TYPES/models/user";

jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn() }));
jest.mock("@SRC/validators/requests", () => ({ requestValidators: { authenticate: jest.fn() } }));

import { postgresClient } from "@SRC/postgres/client";
import { requestValidators } from "@SRC/validators/requests";

import { SIDEKICK_AGENT_ID } from "./access";
import {
  canReadVariables,
  canWriteVariables,
  handleSidekickSecret,
  readSecretReceipt,
  SIDEKICK_SECRET_TOOL_NAME,
  storeSidekickSecret,
  VARIABLE_NAME_PATTERN,
} from "./secret-store";

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION = "22222222-2222-4222-8222-222222222222";
const CALL = "call-1";
const PLAIN = "sk-super-secret-value-123";

const makeUser = (over: Partial<User> & { variables?: "read" | "write" } = {}): User => {
  const { variables, ...rest } = over;
  return {
    id: 7,
    email: "a@example.com",
    role: { id: "r1", name: "editor", agents: "write", variables: variables ?? "write" } as User["role"],
    ...rest,
  } as User;
};

const pendingPart = (over: Record<string, unknown> = {}) => ({
  type: `tool-${SIDEKICK_SECRET_TOOL_NAME}`,
  toolCallId: CALL,
  input: { purpose: "Search", suggested_name: "TAVILY_KEY" },
  state: "approval-requested",
  approval: { id: "ap-1" },
  ...over,
});

type State = {
  sessions: any[];
  messages: any[];
  variables: any[];
};

const makeState = (over: Partial<State> = {}): State => ({
  sessions: [{ id: SESSION, agent: SIDEKICK_AGENT_ID, user: 7, metadata: { keep: "me" } }],
  messages: [{ session: SESSION, content: JSON.stringify({ id: "m1", role: "assistant", parts: [pendingPart()] }) }],
  variables: [],
  ...over,
});

const createFakeDb = (state: State) => {
  const inserted: { table: string; row: any }[] = [];
  const tableRows = (table: string): any[] =>
    table === "agent_sessions" ? state.sessions : table === "agent_messages" ? state.messages : state.variables;
  const from = (table: string) => {
    let criteria: Record<string, unknown> = {};
    const matches = () => tableRows(table).filter((r) => Object.entries(criteria).every(([k, v]) => r[k] === v));
    const builder: any = {
      where(c: Record<string, unknown>) {
        criteria = c;
        return builder;
      },
      forUpdate: () => builder,
      orderBy: () => builder,
      select: () => builder,
      first: async () => matches()[0],
      then: (resolve: any, reject: any) => Promise.resolve(matches()).then(resolve, reject),
      insert: async (row: any) => {
        inserted.push({ table, row });
        tableRows(table).push({ ...row });
      },
      update: async (patch: any) => {
        for (const r of matches()) Object.assign(r, patch);
      },
    };
    return builder;
  };
  const db: any = { from, transaction: async (cb: any) => cb({ from }) };
  return { db, inserted };
};

beforeAll(() => {
  process.env.NEXTAUTH_SECRET = "test-secret";
  process.env.EXULU_ENTERPRISE_LICENSE = "EXULU_EE_test";
});

const decrypt = (v: string) => CryptoJS.AES.decrypt(v, process.env.NEXTAUTH_SECRET as string).toString(CryptoJS.enc.Utf8);
const body = (over: Record<string, unknown> = {}) => ({
  session: SESSION,
  toolCallId: CALL,
  name: "TAVILY_KEY",
  value: PLAIN,
  provider: "tavily",
  ...over,
});

describe("rights helpers", () => {
  it("write is super admin or variables write; read is write or variables read", () => {
    expect(canWriteVariables(makeUser({ variables: "write" }))).toBe(true);
    expect(canWriteVariables(makeUser({ variables: "read" }))).toBe(false);
    expect(canWriteVariables(makeUser({ variables: "read", super_admin: true }))).toBe(true);
    expect(canWriteVariables(undefined)).toBe(false);
    expect(canReadVariables(makeUser({ variables: "read" }))).toBe(true);
    expect(canReadVariables(makeUser({ variables: "write" }))).toBe(true);
    expect(canReadVariables(makeUser({ role: { id: "r", name: "x" } as any }))).toBe(false);
    expect(canReadVariables(undefined)).toBe(false);
  });

  it("a role named like an admin is not a super admin", () => {
    expect(canWriteVariables(makeUser({ role: { id: "r", name: "super_admin", variables: "read" } as any }))).toBe(false);
  });

  it("name pattern", () => {
    expect(VARIABLE_NAME_PATTERN.test("TAVILY_KEY")).toBe(true);
    expect(VARIABLE_NAME_PATTERN.test("1bad name")).toBe(false);
  });
});

describe("storeSidekickSecret", () => {
  it("stores an encrypted variable and a receipt for a pending call in the caller's Sidekick session", async () => {
    const state = makeState();
    const { db, inserted } = createFakeDb(state);
    const out = await storeSidekickSecret(db, makeUser(), body());
    expect(out).toEqual({ status: 200, body: { ok: true, variable: "TAVILY_KEY" } });
    const row = inserted.find((i) => i.table === "variables")!.row;
    expect(row.name).toBe("TAVILY_KEY");
    expect(row.value).not.toBe(PLAIN);
    expect(row.encrypted).toBe(true);
    expect(row.allow_skill_access).toBe(false);
    expect(decrypt(row.value)).toBe(PLAIN);
    const meta = state.sessions[0].metadata;
    expect(meta.keep).toBe("me");
    expect(meta.sidekick_secrets[CALL]).toMatchObject({ variable: "TAVILY_KEY", provider: "tavily" });
    expect(typeof meta.sidekick_secrets[CALL].at).toBe("string");
    expect(JSON.stringify(meta)).not.toContain(PLAIN);
  });

  it("keeps another call's receipt and reads metadata stored as a string", async () => {
    const state = makeState();
    state.sessions[0].metadata = JSON.stringify({ sidekick_secrets: { old: { variable: "OLD", at: "x" } } });
    const { db } = createFakeDb(state);
    await storeSidekickSecret(db, makeUser(), body());
    expect(Object.keys(state.sessions[0].metadata.sidekick_secrets).sort()).toEqual([CALL, "old"]);
  });

  it("works with a dynamic-tool part", async () => {
    const part = pendingPart({ type: "dynamic-tool", toolName: SIDEKICK_SECRET_TOOL_NAME });
    const state = makeState({ messages: [{ session: SESSION, content: JSON.stringify({ parts: [part] }) }] });
    const { db } = createFakeDb(state);
    expect((await storeSidekickSecret(db, makeUser(), body())).status).toBe(200);
  });

  const refused404 = async (state: State, user = makeUser()) => {
    const { db, inserted } = createFakeDb(state);
    const out = await storeSidekickSecret(db, user, body());
    expect(out).toEqual({ status: 404, body: { ok: false, error: "not_pending" } });
    expect(inserted).toEqual([]);
    expect(state.sessions[0].metadata.sidekick_secrets).toBeUndefined();
  };

  it("refuses a tool call id that is not pending", async () => {
    await refused404(
      makeState({ messages: [{ session: SESSION, content: JSON.stringify({ parts: [pendingPart({ state: "output-available" })] }) }] }),
    );
  });

  it("refuses a tool call id that does not exist", async () => {
    await refused404(makeState({ messages: [] }));
  });

  it("refuses a call of another tool", async () => {
    await refused404(
      makeState({ messages: [{ session: SESSION, content: JSON.stringify({ parts: [pendingPart({ type: "tool-sidekick_agent_update" })] }) }] }),
    );
    await refused404(
      makeState({
        messages: [{ session: SESSION, content: JSON.stringify({ parts: [pendingPart({ type: "dynamic-tool", toolName: "other" })] }) }],
      }),
    );
  });

  it("refuses another user's session", async () => {
    const state = makeState();
    state.sessions[0].user = 8;
    await refused404(state);
  });

  it("refuses a session of another agent", async () => {
    const state = makeState();
    state.sessions[0].agent = "99999999-9999-4999-8999-999999999999";
    await refused404(state);
  });

  it("refuses an unknown session", async () => {
    const { db, inserted } = createFakeDb(makeState());
    const out = await storeSidekickSecret(db, makeUser(), body({ session: OTHER_SESSION }));
    expect(out).toEqual({ status: 404, body: { ok: false, error: "not_pending" } });
    expect(inserted).toEqual([]);
  });

  it("matches a session owner stored as a string", async () => {
    const state = makeState();
    state.sessions[0].user = "7";
    const { db } = createFakeDb(state);
    expect((await storeSidekickSecret(db, makeUser(), body())).status).toBe(200);
  });

  it("refuses a user without the variables write right", async () => {
    const { db, inserted } = createFakeDb(makeState());
    const out = await storeSidekickSecret(db, makeUser({ variables: "read" }), body());
    expect(out).toEqual({ status: 403, body: { ok: false, error: "no_access" } });
    expect(inserted).toEqual([]);
  });

  it("refuses a user who may not use the Sidekick", async () => {
    const { db, inserted } = createFakeDb(makeState());
    const user = makeUser({ role: { id: "r", name: "editor", agents: "read", variables: "write" } as any });
    const out = await storeSidekickSecret(db, user, body());
    expect(out).toEqual({ status: 403, body: { ok: false, error: "no_access" } });
    expect(inserted).toEqual([]);
  });

  it("an existing name is not replaced without replace: true", async () => {
    const state = makeState({ variables: [{ name: "TAVILY_KEY", value: "old", encrypted: true, allow_skill_access: true }] });
    const { db } = createFakeDb(state);
    const out = await storeSidekickSecret(db, makeUser(), body());
    expect(out).toEqual({ status: 409, body: { ok: false, error: "exists" } });
    expect(state.variables[0].value).toBe("old");
    expect(state.sessions[0].metadata.sidekick_secrets).toBeUndefined();
  });

  it("an existing name is replaced with replace: true and keeps allow_skill_access", async () => {
    const state = makeState({ variables: [{ name: "TAVILY_KEY", value: "old", encrypted: false, allow_skill_access: true }] });
    const { db, inserted } = createFakeDb(state);
    const out = await storeSidekickSecret(db, makeUser(), body({ replace: true }));
    expect(out.status).toBe(200);
    expect(inserted.filter((i) => i.table === "variables")).toEqual([]);
    expect(decrypt(state.variables[0].value)).toBe(PLAIN);
    expect(state.variables[0].encrypted).toBe(true);
    expect(state.variables[0].allow_skill_access).toBe(true);
    expect(state.sessions[0].metadata.sidekick_secrets[CALL].variable).toBe("TAVILY_KEY");
  });

  it("existing: true records a receipt without touching the value", async () => {
    const state = makeState({ variables: [{ name: "OLD-name", value: "keep", encrypted: true }] });
    const { db } = createFakeDb(state);
    const out = await storeSidekickSecret(db, makeUser(), { session: SESSION, toolCallId: CALL, name: "OLD-name", existing: true, provider: "brave" });
    expect(out).toEqual({ status: 200, body: { ok: true, variable: "OLD-name" } });
    expect(state.variables[0].value).toBe("keep");
    expect(state.sessions[0].metadata.sidekick_secrets[CALL]).toMatchObject({ variable: "OLD-name", provider: "brave" });
  });

  it("existing: true needs only the read right", async () => {
    const state = makeState({ variables: [{ name: "K", value: "v", encrypted: true }] });
    const { db } = createFakeDb(state);
    const out = await storeSidekickSecret(db, makeUser({ variables: "read" }), { session: SESSION, toolCallId: CALL, name: "K", existing: true });
    expect(out.status).toBe(200);
    const none = await storeSidekickSecret(db, makeUser({ role: { id: "r", name: "x", agents: "write" } as any }), {
      session: SESSION,
      toolCallId: CALL,
      name: "K",
      existing: true,
    });
    expect(none).toEqual({ status: 403, body: { ok: false, error: "no_access" } });
  });

  it("existing: true with an unknown name answers unknown_variable", async () => {
    const { db } = createFakeDb(makeState());
    const out = await storeSidekickSecret(db, makeUser(), { session: SESSION, toolCallId: CALL, name: "NOPE", existing: true });
    expect(out).toEqual({ status: 404, body: { ok: false, error: "unknown_variable" } });
  });

  it.each([
    ["both value and existing", body({ existing: true })],
    ["neither", { session: SESSION, toolCallId: CALL, name: "TAVILY_KEY" }],
    ["existing false and no value", { session: SESSION, toolCallId: CALL, name: "TAVILY_KEY", existing: false }],
    ["a bad name", body({ name: "1bad name" })],
    ["an empty value", body({ value: "" })],
    ["a value over 10,000 characters", body({ value: "x".repeat(10001) })],
    ["an unknown provider", body({ provider: "bing" })],
    ["a session that is not a uuid", body({ session: "nope" })],
    ["an extra field", body({ extra: 1 })],
    ["not an object", "text"],
  ])("rejects a body with %s (400)", async (_label, raw) => {
    const { db, inserted } = createFakeDb(makeState());
    const out = await storeSidekickSecret(db, makeUser(), raw);
    expect(out).toEqual({ status: 400, body: { ok: false, error: "invalid" } });
    expect(inserted).toEqual([]);
  });

  it("the result body and thrown errors never contain the value", async () => {
    const { db } = createFakeDb(makeState());
    const out = await storeSidekickSecret(db, makeUser(), body());
    expect(JSON.stringify(out)).not.toContain(PLAIN);
    const failing: any = { transaction: async () => { throw new Error(`insert into variables values ('${PLAIN}')`); } };
    let thrown: unknown;
    try {
      await storeSidekickSecret(failing, makeUser(), body());
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(String((thrown as Error).message)).not.toContain(PLAIN);
    expect((thrown as Error).cause).toBeUndefined();
  });

  it("a unique violation on insert answers exists", async () => {
    const failing: any = { transaction: async () => { throw Object.assign(new Error("dup"), { code: "23505" }); } };
    expect(await storeSidekickSecret(failing, makeUser(), body())).toEqual({ status: 409, body: { ok: false, error: "exists" } });
  });
});

describe("readSecretReceipt", () => {
  it("reads the receipt of one call, and nothing for another", async () => {
    const state = makeState();
    const { db } = createFakeDb(state);
    await storeSidekickSecret(db, makeUser(), body());
    expect(await readSecretReceipt(db, SESSION, CALL)).toMatchObject({ variable: "TAVILY_KEY", provider: "tavily" });
    expect(await readSecretReceipt(db, SESSION, "other")).toBeUndefined();
    expect(await readSecretReceipt(db, OTHER_SESSION, CALL)).toBeUndefined();
  });
});

describe("handleSidekickSecret", () => {
  const makeRes = () => {
    const res: any = { statusCode: 0, payload: undefined };
    res.status = (c: number) => ((res.statusCode = c), res);
    res.json = (p: unknown) => ((res.payload = p), res);
    return res;
  };

  afterEach(() => jest.restoreAllMocks());

  it("does not log the request body, on success or on failure", async () => {
    const spies = [jest.spyOn(console, "log"), jest.spyOn(console, "error"), jest.spyOn(console, "warn"), jest.spyOn(console, "info")].map((s) =>
      s.mockImplementation(() => undefined),
    );
    (requestValidators.authenticate as jest.Mock).mockResolvedValue({ user: makeUser() });
    const state = makeState();
    const { db } = createFakeDb(state);
    (postgresClient as jest.Mock).mockResolvedValue({ db });
    const ok = makeRes();
    await handleSidekickSecret({ body: body() } as any, ok);
    expect(ok.statusCode).toBe(200);
    expect(ok.payload).toEqual({ ok: true, variable: "TAVILY_KEY" });

    (postgresClient as jest.Mock).mockResolvedValue({ db: { transaction: async () => { throw new Error(`boom ${PLAIN}`); } } });
    const bad = makeRes();
    await handleSidekickSecret({ body: body() } as any, bad);
    expect(bad.statusCode).toBe(500);
    expect(JSON.stringify(bad.payload)).not.toContain(PLAIN);

    for (const spy of spies) {
      for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(PLAIN);
    }
  });

  it("answers 401 without a user and does not touch the database", async () => {
    (requestValidators.authenticate as jest.Mock).mockResolvedValue({ error: true });
    (postgresClient as jest.Mock).mockClear();
    const res = makeRes();
    await handleSidekickSecret({ body: body() } as any, res);
    expect(res.statusCode).toBe(401);
    expect(postgresClient).not.toHaveBeenCalled();
  });
});
