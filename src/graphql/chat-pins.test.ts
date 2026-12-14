import { pinnedChats, setChatPinned } from "./chat-pins";

const user = { id: 7, type: "user", role: { id: "staff" } } as any;
const table = { name: { plural: "agent_sessions", singular: "agent_session" }, RBAC: true } as any;
function fixture(visible = true) {
  const sessions = {
    whereNull: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(visible ? { id: "s" } : undefined),
    select: jest.fn().mockReturnThis(),
    join: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
  };
  const pins = {
    insert: jest.fn().mockReturnThis(), onConflict: jest.fn().mockReturnThis(),
    ignore: jest.fn(), where: jest.fn().mockReturnThis(), del: jest.fn(),
  };
  const db: any = jest.fn((name) => {
    if (name === "agent_sessions") return sessions;
    if (name === "chat_pins") return pins;
    throw new Error("Unexpected table");
  });
  return { viewer: { db, table, user }, sessions, pins };
}

test("pins only visible conversations, without writing the session", async () => {
  const { viewer, sessions, pins } = fixture();
  await expect(setChatPinned(viewer, "s", true)).resolves.toBe(true);
  expect(sessions.whereNull).toHaveBeenCalledWith("agent_sessions.run");
  expect(sessions.where).toHaveBeenCalledWith(expect.any(Function)); // RBAC
  expect(sessions.where).toHaveBeenCalledWith("agent_sessions.id", "s");
  expect(pins.insert).toHaveBeenCalledWith({ user_id: 7, session_id: "s" });
  expect(pins.onConflict).toHaveBeenCalledWith(["user_id", "session_id"]);
  expect(pins.ignore).toHaveBeenCalled();
});
test("a missing or inaccessible chat cannot be pinned", async () => {
  const { viewer, pins } = fixture(false);
  await expect(setChatPinned(viewer, "s", true)).resolves.toBe(false);
  expect(pins.insert).not.toHaveBeenCalled();
});
test("rechecks read access on the viewer's pins in this agent, newest pin first", () => {
  const { viewer, sessions } = fixture();
  pinnedChats(viewer, "a", ["id", "title"]);
  expect(sessions.where).toHaveBeenCalledWith(expect.any(Function));
  expect(sessions.where).toHaveBeenCalledWith("agent_sessions.agent", "a");
  expect(sessions.where).toHaveBeenCalledWith("chat_pins.user_id", 7);
  expect(sessions.whereNull).toHaveBeenCalledWith("agent_sessions.run");
  expect(sessions.orderBy).toHaveBeenCalledWith("chat_pins.pinned_at", "desc");
});
test("unpin targets only the viewer's pin, even after losing access", async () => {
  const { viewer, pins, sessions } = fixture(false);
  await expect(setChatPinned(viewer, "s", false)).resolves.toBe(true);
  expect(pins.where).toHaveBeenCalledWith({ user_id: 7, session_id: "s" });
  expect(pins.del).toHaveBeenCalled();
  expect(sessions.first).not.toHaveBeenCalled();
});
test.each([undefined, {id: 1, type:"api"}, {id: 1, via_companion:true}, {id: 1, scope_mode:"agents"}])(
  "rejects a non-workspace caller %j before querying", async (caller) => {
    const { viewer } = fixture();
    const ctx = { ...viewer, user: caller as any };
    expect(() => pinnedChats(ctx, "a", ["id"])).toThrow("signed-in");
    await expect(setChatPinned(ctx, "s", true)).rejects.toThrow("signed-in");
    await expect(setChatPinned(ctx, "s", false)).rejects.toThrow("signed-in");
    expect(viewer.db).not.toHaveBeenCalled();
  },
);
