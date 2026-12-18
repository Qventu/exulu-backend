/**
 * The outputs the Sidekick's eval and routine tools return, shared with the
 * frontend's result cards (the contract between the repos), and the helpers
 * every such tool uses to map a GraphQL outcome onto them.
 */
import type { User } from "@EXULU_TYPES/models/user";

/** The resource a result names. */
export type SidekickResource =
  | { type: "agent"; id: string; label: string }
  | { type: "eval_set"; id: string; label: string }
  | { type: "eval_run"; id: string; label: string; evalSetId: string }
  | { type: "routine"; id: string; label: string };

/** Final outputs (the agent tools keep their own output type). */
export type SidekickOpOutput =
  | { type: "sidekick_changed"; action: "created" | "updated"; resource: SidekickResource; changed: string[]; result: string }
  | {
      type: "sidekick_eval_results";
      resource: Extract<SidekickResource, { type: "eval_run" }>;
      passThreshold: number;
      total: number;
      passed: number;
      failed: number;
      errored: number;
      open: number;
      stoppedEarly?: "not_started" | "time_limit";
      cases: Array<{
        id: string;
        name: string;
        state: "waiting" | "running" | "passed" | "failed" | "error";
        score?: number;
        question: string;
        expected: string;
        answer?: string;
        error?: string;
      }>;
      result: string;
    }
  | {
      type: "sidekick_schedule";
      action: "read" | "set" | "removed";
      resource: Extract<SidekickResource, { type: "routine" }>;
      schedule: string | null;
      next: string | null;
      timezone: string;
      result: string;
    }
  | {
      type: "sidekick_routine_run";
      resource: Extract<SidekickResource, { type: "routine" }>;
      state: "completed" | "failed" | "waiting_approval" | "running" | "not_started";
      sessionId?: string;
      error?: string;
      result: string;
    }
  | { type: "sidekick_no_access"; result: string }
  | { type: "sidekick_error"; result: string };

/** Preliminary outputs yielded while a tool works. */
export type SidekickProgress =
  | {
      type: "sidekick_eval_progress";
      evalRunId: string;
      evalSetId: string;
      total: number;
      done: number;
      cases: Array<{ id: string; name: string; state: "waiting" | "running" | "passed" | "failed" | "error"; score?: number }>;
    }
  | { type: "sidekick_routine_progress"; routineId: string; state: string };

/**
 * Messages the access checks in src/graphql/mutations/index.ts and
 * utilities/access-control.ts throw, and the routine resolvers' refusals in
 * src/graphql/schemas/index.ts ("You don't have access to this workflow
 * template.", "You don't have permission to manage routine triggers. …").
 */
const ACCESS_DENIED =
  /Insufficient (user |role |team )?permissions|Only the creator|Access control error|Only the owners|You don't have (write )?(access|permission)/i;

export const isAccessRefusal = (message: string): boolean => ACCESS_DENIED.test(message);

/**
 * A `sidekick_error`. Typed as that member so the agent tools, whose own
 * output union shares it, can use it too.
 */
export const opError = (result: string): Extract<SidekickOpOutput, { type: "sidekick_error" }> => ({ type: "sidekick_error", result });

export const opNoAccess = (result: string): Extract<SidekickOpOutput, { type: "sidekick_no_access" }> => ({
  type: "sidekick_no_access",
  result,
});

/** The first GraphQL error: an access refusal → sidekick_no_access, anything else → sidekick_error. */
export const fromGraphqlErrors = (errors: Array<{ message: string }>): SidekickOpOutput => {
  const message = errors[0]?.message ?? "The request failed.";
  return isAccessRefusal(message) ? opNoAccess(message) : opError(message);
};

/** The eval and routine workers refuse a job whose user has no role id. */
export const requireRole = (user: User): SidekickOpOutput | null =>
  user?.role?.id
    ? null
    : opError("This cannot run because your account has no role. Ask an administrator to assign you one; nothing was changed.");
