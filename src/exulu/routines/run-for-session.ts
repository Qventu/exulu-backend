/**
 * The routine run a chat session belongs to, with the routine's work-status
 * list — what the chat view needs to show and change the run's work status
 * without going back to the runs list.
 *
 * job_results has no access rule of its own (see runs-query.ts): the caller
 * passes the routines the user may read, and a run of any other routine does
 * not exist as far as this lookup is concerned.
 */
import { mapRoutineRunRow } from "./runs-query";
import { loadRoutineWorkStatusConfig } from "./work-status-store";

type ReadableRoutine = { id: string; name?: string; agent?: string };

export async function routineRunForSession(
  db: any,
  sessionId: string | undefined | null,
  routineById: Map<string, ReadableRoutine>,
): Promise<{ run: ReturnType<typeof mapRoutineRunRow>; work_statuses: unknown } | null> {
  const readableIds = [...routineById.keys()];
  if (!sessionId || readableIds.length === 0) return null;
  // A retried run keeps its row, so there is one run per session; newest
  // first all the same, in case a session was ever reused.
  const row = await db("job_results")
    .where({ session: sessionId, type: "workflow" })
    .whereIn("workflow", readableIds)
    .orderBy("createdAt", "desc")
    .first();
  if (!row) return null;
  const routine = await loadRoutineWorkStatusConfig(db, row.workflow);
  return {
    run: mapRoutineRunRow(row, routineById),
    work_statuses: routine?.config ?? { statuses: [], default: null },
  };
}
