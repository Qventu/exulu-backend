import type { Queue } from "bullmq";

const QUIET_MS = 5_000;

/** Only committed chunk changes call this handler. No work is scheduled at boot. */
export function createProjectionEvents(
  queue: Pick<Queue, "add"> | undefined,
  runLocally: (contextId: string) => Promise<unknown>,
) {
  // Without Redis, keep at most one pending update per context and run fits serially.
  const pending = new Map<string, NodeJS.Timeout>();
  let running = Promise.resolve();
  function scheduleLocal(id: string, attempt = 1) {
    clearTimeout(pending.get(id));
    const timer = setTimeout(() => {
      running = running.then(async () => {
        if (pending.get(id) !== timer) return;
        pending.delete(id);
        try {
          await runLocally(id);
        } catch (error) {
          console.warn("[EXULU] Projection failed for", id, error);
          if (attempt < 3 && !pending.has(id)) scheduleLocal(id, attempt + 1);
        }
      });
    }, QUIET_MS).unref();
    pending.set(id, timer);
  }

  return async (contextId: string) => {
    if (!queue) return scheduleLocal(contextId);
    try {
      // Replace only delayed jobs. A write during a fit needs its own follow-up
      // because the running transaction cannot see it.
      await queue.add(
        "project-context",
        { type: "projections", context: contextId },
        {
          delay: QUIET_MS,
          deduplication: { id: contextId, ttl: QUIET_MS, extend: true, replace: true },
          attempts: 3,
          backoff: { type: "exponential", delay: QUIET_MS },
          removeOnComplete: 5,
          removeOnFail: 10,
        },
      );
    } catch (error) {
      // The write already succeeded. A queue outage must not fail ingestion.
      console.warn("[EXULU] Could not queue projection for", contextId, error);
    }
  };
}
