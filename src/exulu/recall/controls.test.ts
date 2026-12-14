import { controlMeeting } from "./controls";
import { recallClient } from "./client";
jest.mock("./env", () => ({ recallEnabled: () => true }));
const actor = { id: 5 };
const when = (h: number) => new Date(Date.now() + h * 3600000).toISOString();
const input = {
  expectedUpdatedAt: when(-1),
  meeting_url: "https://example.test/meeting",
  join_at: when(2),
  target_rights_mode: "private",
  target_rbac_roles: [],
  target_rbac_users: [],
  post_processing_prompts: [],
};
function fixture(overrides = {}) {
  const row = {
    created_by: "5",
    source: "recall",
    recall_bot_id: "bot",
    status: "queued",
    updatedAt: input.expectedUpdatedAt,
    join_at: when(1),
    ...overrides,
  };
  const q = {
    where: () => q,
    forUpdate: () => q,
    noWait: () => q,
    first: async () => row,
    update: jest.fn((changes) => ({ returning: async () => [{ ...row, ...changes }] })),
  };
  return { db: { transaction: (op: any) => op(() => q) } as any, update: q.update };
}
afterEach(() => jest.restoreAllMocks());
it("updates the existing provider bot and keeps the job", async () => {
  const patch = jest.spyOn(recallClient, "updateScheduledBot").mockResolvedValue({ id: "bot" });
  const { db } = fixture();
  const result = await controlMeeting(db, actor, { id: "j", action: "EDIT", input });
  expect(patch).toHaveBeenCalledWith("bot", {
    meeting_url: input.meeting_url,
    join_at: input.join_at,
  });
  expect(result.status).toBe("queued");
  expect(result.target_rbac_users).toBe("[]");
});
it("refuses shared readers, stale edits, late edits and non-meeting jobs", async () => {
  const patch = jest.spyOn(recallClient, "updateScheduledBot");
  for (const change of [
    { rights_mode: "public", created_by: 77 },
    { source: "live" },
    { updatedAt: when(-2) },
    { join_at: when(0.01) },
    { bot_status: "joining_call" },
    { status: "saved" },
  ]) {
    const { db } = fixture(change);
    await expect(controlMeeting(db, actor, { id: "j", action: "EDIT", input })).rejects.toThrow(
      "MEETING_",
    );
  }
  expect(patch).not.toHaveBeenCalled();
});
it("never hides a booking on provider failure", async () => {
  const { db, update } = fixture();
  jest
    .spyOn(recallClient, "deleteScheduledBot")
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValueOnce(undefined);
  await expect(controlMeeting(db, actor, { id: "j", action: "CANCEL" })).rejects.toThrow(
    "UNCONFIRMED",
  );
  expect(update).not.toHaveBeenCalled();
  expect((await controlMeeting(db, actor, { id: "j", action: "CANCEL" })).status).toBe("cancelled");
});
it("leaves the captured segment queued until confirmation, and does not repeat the exit", async () => {
  const leave = jest.spyOn(recallClient, "leaveCall").mockResolvedValue(undefined);
  const job = await controlMeeting(fixture({ bot_status: "in_call_recording" }).db, actor, {
    id: "j",
    action: "LEAVE",
  });
  expect(job).toMatchObject({ status: "queued", bot_status: "leave_requested" });
  const { db } = fixture(job);
  await controlMeeting(db, actor, { id: "j", action: "LEAVE" });
  expect(leave).toHaveBeenCalledTimes(1);
  jest
    .spyOn(recallClient, "retrieveBot")
    .mockResolvedValue({ id: "bot", status_changes: [{ code: "call_ended" }] });
  expect((await controlMeeting(db, actor, { id: "j", action: "CHECK" })).bot_status).toBe(
    "call_ended",
  );
});
