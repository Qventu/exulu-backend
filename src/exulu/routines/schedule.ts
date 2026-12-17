/**
 * A routine's cron schedule lives in its queue as a BullMQ job scheduler. These
 * helpers are the one place that knows the scheduler key, so the upsert, read
 * and remove resolvers cannot drift apart.
 */

// The part of a BullMQ Queue these helpers use (JobSchedulerJson.pattern / .next).
export type SchedulerQueue = {
  getJobScheduler(key: string): Promise<{ pattern?: string; next?: number } | undefined | null>;
  removeJobScheduler(key: string): Promise<boolean>;
};

export const workflowScheduleKey = (workflowId: string): string =>
  `${workflowId}-workflow-schedule`;

export const readWorkflowSchedule = async (
  queue: SchedulerQueue,
  workflowId: string,
): Promise<{ schedule: string; next: string | null } | null> => {
  const scheduler = await queue.getJobScheduler(workflowScheduleKey(workflowId));
  if (!scheduler?.pattern) {
    return null;
  }
  return {
    schedule: scheduler.pattern,
    next: typeof scheduler.next === "number" ? new Date(scheduler.next).toISOString() : null,
  };
};

export const removeWorkflowSchedule = (queue: SchedulerQueue, workflowId: string): Promise<boolean> =>
  queue.removeJobScheduler(workflowScheduleKey(workflowId));
