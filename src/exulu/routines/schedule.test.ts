import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  readWorkflowSchedule,
  removeWorkflowSchedule,
  workflowScheduleKey,
  type SchedulerQueue,
} from "./schedule";

const fakeQueue = (scheduler: Awaited<ReturnType<SchedulerQueue["getJobScheduler"]>>, removed = true) => {
  const calls: string[] = [];
  const queue: SchedulerQueue = {
    getJobScheduler: async (key) => {
      calls.push(`get:${key}`);
      return scheduler;
    },
    removeJobScheduler: async (key) => {
      calls.push(`remove:${key}`);
      return removed;
    },
  };
  return { queue, calls };
};

describe("workflowScheduleKey", () => {
  it("is the key upsertWorkflowSchedule has always used", () => {
    expect(workflowScheduleKey("abc")).toBe("abc-workflow-schedule");
  });
});

describe("readWorkflowSchedule", () => {
  it("returns the cron pattern and the next run as an ISO string", async () => {
    const { queue, calls } = fakeQueue({ pattern: "0 8 * * *", next: 1797500000000 });
    await expect(readWorkflowSchedule(queue, "r1")).resolves.toEqual({
      schedule: "0 8 * * *",
      next: new Date(1797500000000).toISOString(),
    });
    expect(calls).toEqual(["get:r1-workflow-schedule"]);
  });

  it("returns null when there is no scheduler", async () => {
    await expect(readWorkflowSchedule(fakeQueue(undefined).queue, "r1")).resolves.toBeNull();
    await expect(readWorkflowSchedule(fakeQueue(null).queue, "r1")).resolves.toBeNull();
  });

  it("returns next: null when the scheduler has no next run", async () => {
    await expect(
      readWorkflowSchedule(fakeQueue({ pattern: "0 8 * * *" }).queue, "r1"),
    ).resolves.toEqual({ schedule: "0 8 * * *", next: null });
  });
});

describe("removeWorkflowSchedule", () => {
  it("passes the queue's answer through, using the shared key", async () => {
    const yes = fakeQueue(undefined, true);
    await expect(removeWorkflowSchedule(yes.queue, "r1")).resolves.toBe(true);
    expect(yes.calls).toEqual(["remove:r1-workflow-schedule"]);
    await expect(removeWorkflowSchedule(fakeQueue(undefined, false).queue, "r1")).resolves.toBe(false);
  });
});

describe("schedule resolvers wiring", () => {
  const source = readFileSync(join(__dirname, "../../graphql/schemas/index.ts"), "utf8");
  const resolver = (name: string): string => {
    const start = source.indexOf(`resolvers.${name} = async`);
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("\n  };", start);
    return source.slice(start, end);
  };

  it("workflowSchedule reads through the helper", () => {
    expect(resolver('Query["workflowSchedule"]')).toContain("readWorkflowSchedule(");
  });

  it("deleteWorkflowSchedule removes through the helper and does not always say not found", () => {
    const body = resolver('Mutation["deleteWorkflowSchedule"]');
    expect(body).toContain("removeWorkflowSchedule(");
    expect(body).toContain('"deleted"');
    expect(body).not.toMatch(/return \{\s*status: "not found",?\s*\};\s*\};?\s*$/);
  });

  it("upsertWorkflowSchedule uses the shared key", () => {
    const body = resolver('Mutation["upsertWorkflowSchedule"]');
    expect(body).toContain("workflowScheduleKey(workflow_template_id)");
    expect(body).not.toContain('"-workflow-schedule"');
  });
});
