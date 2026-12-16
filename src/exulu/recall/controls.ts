import type { Knex } from "knex";
import { recallClient, RecallApiError } from "./client";
import { recallEnabled } from "./env";
import type { CreateMeetingBotInput } from "./service";

type Edit = Required<
  Pick<CreateMeetingBotInput, "target_rbac_users" | "target_rbac_roles" | "post_processing_prompts">
> & {
  expectedUpdatedAt: string;
  meeting_url: string;
  join_at: string;
  title?: string | null;
  language?: string | null;
  project_id?: string | null;
  target_rights_mode: string;
};
type Command = { id: string; action: "EDIT" | "CANCEL" | "LEAVE" | "CHECK"; input?: Edit };
const ended = ["call_ended", "done", "fatal"];
const table = "transcription_jobs";

async function provider<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    // A provider error body can contain meeting links. Do not return it to the UI.
    if (error instanceof RecallApiError && [400, 405, 409].includes(error.status)) {
      throw new Error("MEETING_STATE_CHANGED");
    }
    throw new Error("MEETING_UNCONFIRMED");
  }
}

function editFields(input: Edit) {
  const joinAt = new Date(input.join_at);
  const url = input.meeting_url.trim();
  if (
    !Number.isFinite(joinAt.getTime()) ||
    joinAt.getTime() < Date.now() + 600000 ||
    !URL.canParse(url) ||
    new URL(url).protocol !== "https:" ||
    !["private", "public", "roles", "users"].includes(input.target_rights_mode) ||
    (input.project_id && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.project_id))
  ) {
    throw new Error("MEETING_INVALID");
  }
  return {
    meeting_url: url,
    join_at: joinAt,
    title: input.title?.trim() || null,
    language: input.language || null,
    project_id: input.project_id || null,
    target_rights_mode: input.target_rights_mode,
    target_rbac_users: JSON.stringify(input.target_rbac_users),
    target_rbac_roles: JSON.stringify(input.target_rbac_roles),
    post_processing_prompts: input.post_processing_prompts.length
      ? JSON.stringify(input.post_processing_prompts)
      : null,
  };
}

/** The server looks up the provider ID. Permission to read a transcript does not confer bot control. */
export async function controlMeeting(
  db: Knex,
  user: {
    id: number | string;
    super_admin?: boolean | null;
    via_companion?: boolean;
    type?: string;
  } | null,
  cmd: Command,
) {
  if (!user?.id || user.via_companion || user.type === "api" || !recallEnabled())
    throw new Error("MEETING_UNAVAILABLE");
  return db.transaction(async (trx) => {
    // Serialize commands and webhooks on this booking only. Provider requests
    // have a single 10s budget. Never spawn a second bot to recover a failure.
    const job = await trx(table).where({ id: cmd.id }).forUpdate().noWait().first();
    if (
      !job ||
      job.source !== "recall" ||
      !job.recall_bot_id ||
      (!user.super_admin && String(job.created_by) !== String(user.id))
    )
      throw new Error("MEETING_UNAVAILABLE");
    const id = job.recall_bot_id;
    if (cmd.action === "CANCEL" && job.status === "cancelled") return job;
    if (cmd.action === "CHECK" && (ended.includes(job.bot_status) || job.status !== "queued"))
      return job;
    if (job.status !== "queued" || ended.includes(job.bot_status))
      throw new Error("MEETING_STATE_CHANGED");
    const scheduled =
      (!job.bot_status || job.bot_status === "ready") &&
      new Date(job.join_at).getTime() > Date.now();
    let changes: Record<string, unknown>;
    switch (cmd.action) {
      case "EDIT": {
        const input = cmd.input;
        if (
          !scheduled ||
          !input ||
          new Date(input.expectedUpdatedAt).getTime() !== new Date(job.updatedAt).getTime() ||
          new Date(job.join_at).getTime() < Date.now() + 600000
        )
          throw new Error("MEETING_STATE_CHANGED");
        const fields = editFields(input);
        await provider(() =>
          recallClient.updateScheduledBot(id, {
            meeting_url: fields.meeting_url,
            join_at: fields.join_at.toISOString(),
          }),
        );
        changes = fields;
        break;
      }
      case "CANCEL":
        if (!scheduled) throw new Error("MEETING_STATE_CHANGED");
        await provider(() => recallClient.deleteScheduledBot(id));
        changes = { status: "cancelled" };
        break;
      case "LEAVE":
        if (scheduled) throw new Error("MEETING_STATE_CHANGED");
        if (job.bot_status === "leave_requested") return job;
        await provider(() => recallClient.leaveCall(id));
        // Keep the job queued so recording.done can still deliver the captured portion.
        changes = { bot_status: "leave_requested" };
        break;
      case "CHECK": {
        const bot = await provider(() => recallClient.retrieveBot(id, true));
        const code = bot.status_changes?.at(-1)?.code;
        if (!code || code === job.bot_status) return job;
        changes =
          code === "fatal"
            ? { bot_status: code, status: "failed", error: "Meeting bot failed" }
            : { bot_status: code };
        break;
      }
      default:
        throw new Error("MEETING_INVALID");
    }
    const [saved] = await trx(table)
      .where({ id: cmd.id })
      .update({ ...changes, updatedAt: new Date() })
      .returning("*");
    return saved;
  });
}
