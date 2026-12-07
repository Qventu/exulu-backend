import { buildSyncTurnMessages, persistSyncTurn } from "./sync-turn-persistence";

const userMessage = {
  id: "m-user-1",
  role: "user",
  parts: [{ type: "text", text: "Körperfett 27 %, männlich, 45" }],
};

let n = 0;
const newId = () => `generated-${++n}`;
beforeEach(() => {
  n = 0;
});

describe("buildSyncTurnMessages", () => {
  it("stores the caller's message and a text answer as one turn", () => {
    expect(buildSyncTurnMessages({ message: userMessage, answer: "Zwei Empfehlungen ...", newId })).toEqual([
      userMessage,
      { id: "generated-1", role: "assistant", parts: [{ type: "text", text: "Zwei Empfehlungen ..." }] },
    ]);
  });

  it("stores a structured answer as its JSON text", () => {
    const answer = { recommendations: [{ key: "a", level: 2 }] };
    const [, assistant] = buildSyncTurnMessages({ message: userMessage, answer, newId });
    expect(assistant.parts).toEqual([{ type: "text", text: JSON.stringify(answer) }]);
  });

  it("gives a message without an id a generated one", () => {
    const { id: _id, ...withoutId } = userMessage;
    const [user] = buildSyncTurnMessages({ message: withoutId, answer: "ok", newId });
    expect(user).toEqual({ ...withoutId, id: "generated-1" });
  });

  it("does not mutate the caller's message", () => {
    const { id: _id, ...withoutId } = userMessage;
    const copy = JSON.parse(JSON.stringify(withoutId));
    buildSyncTurnMessages({ message: withoutId, answer: "ok", newId });
    expect(withoutId).toEqual(copy);
  });

  it.each([undefined, null, "", "   "])("stores no assistant message for an empty answer (%p)", (answer) => {
    expect(buildSyncTurnMessages({ message: userMessage, answer, newId })).toEqual([userMessage]);
  });

  it.each([undefined, null, "text", { role: "user" }, { role: "assistant", parts: [{ type: "text", text: "x" }] }, { role: "user", parts: [] }])(
    "stores no user message when the request body carried none it can keep (%p)",
    (message) => {
      const stored = buildSyncTurnMessages({ message, answer: "ok", newId });
      expect(stored.map((m) => m.role)).toEqual(["assistant"]);
    },
  );
});

describe("persistSyncTurn", () => {
  const deps = (overrides: Record<string, unknown> = {}) => ({
    session: "s1",
    userId: 7,
    message: userMessage,
    answer: "ok",
    model: "azure/gpt-4o",
    save: jest.fn(async () => {}),
    findMessageSession: jest.fn(async () => undefined as string | undefined),
    newId,
    ...overrides,
  });

  it("saves the turn under the session, the caller and the model", async () => {
    const d = deps();
    await expect(persistSyncTurn(d)).resolves.toBe(true);
    expect(d.save).toHaveBeenCalledWith({
      session: "s1",
      user: 7,
      model: "azure/gpt-4o",
      messages: [userMessage, { id: "generated-1", role: "assistant", parts: [{ type: "text", text: "ok" }] }],
    });
  });

  it("does nothing without a session", async () => {
    const d = deps({ session: null });
    await expect(persistSyncTurn(d)).resolves.toBe(false);
    expect(d.save).not.toHaveBeenCalled();
  });

  it("does nothing for an anonymous caller, like the streaming route", async () => {
    const d = deps({ userId: undefined });
    await expect(persistSyncTurn(d)).resolves.toBe(false);
    expect(d.save).not.toHaveBeenCalled();
  });

  it("does nothing when there is nothing to store", async () => {
    const d = deps({ message: null, answer: "" });
    await expect(persistSyncTurn(d)).resolves.toBe(false);
    expect(d.save).not.toHaveBeenCalled();
  });

  it("keeps the caller's message id when it is new or already in this session (a retry)", async () => {
    for (const existing of [undefined, "s1"]) {
      const d = deps({ findMessageSession: jest.fn(async () => existing) });
      await persistSyncTurn(d);
      expect((d.save as jest.Mock).mock.calls[0][0].messages[0].id).toBe("m-user-1");
    }
  });

  it("gives the message a fresh id when another session already stores that id", async () => {
    // saveChat upserts on message_id: a client that reuses one id for every
    // call would otherwise move its earlier message out of the other session.
    const d = deps({ findMessageSession: jest.fn(async () => "another-session") });
    await persistSyncTurn(d);
    const [user] = (d.save as jest.Mock).mock.calls[0][0].messages;
    expect(user.id).not.toBe("m-user-1");
    expect(user.parts).toEqual(userMessage.parts);
  });

  it("never lets a storage failure reach the caller", async () => {
    const log = jest.fn();
    const d = deps({ save: jest.fn(async () => Promise.reject(new Error("db down"))), log });
    await expect(persistSyncTurn(d)).resolves.toBe(false);
    expect(log).toHaveBeenCalled();
  });
});

/**
 * Wiring gate, asserted against the source text the way core-schema.test.ts
 * asserts routes.ts: the run route cannot be mounted in a unit test (it pulls
 * in the whole platform), and a helper that nothing calls is how this gap
 * existed in the first place.
 */
describe("the synchronous run route stores its turn", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const source = readFileSync(join(__dirname, "routes.ts"), "utf8");
  const start = source.indexOf("response = await generateSync({");
  const end = source.indexOf("// Compaction endpoint", start);
  const syncBranch = source.slice(start, end);

  it("finds the synchronous branch", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
  });

  it("stores a plain answer before it responds", () => {
    const store = syncBranch.indexOf("await storeSyncTurn(response)");
    const respond = syncBranch.indexOf("res.status(200).json(response)");
    expect(store).toBeGreaterThan(-1);
    expect(store).toBeLessThan(respond);
  });

  it("stores a structured answer only when shaping succeeded, before it responds", () => {
    const store = syncBranch.indexOf("if (shaped.status === 200) await storeSyncTurn(shaped.body)");
    const respond = syncBranch.indexOf("res.status(shaped.status).json(shaped.body)");
    expect(store).toBeGreaterThan(-1);
    expect(store).toBeLessThan(respond);
  });

  it("passes the session header, the caller and the real saveChat", () => {
    const helper = source.slice(source.indexOf("const storeSyncTurn ="), start);
    expect(helper).toContain("persistSyncTurn({");
    expect(helper).toContain("session: headers.session");
    expect(helper).toContain("userId: user?.id");
    expect(helper).toContain("message: req.body.message");
    expect(helper).toContain("save: saveChat");
    expect(helper).toContain('.where({ message_id: messageId })');
  });
});
