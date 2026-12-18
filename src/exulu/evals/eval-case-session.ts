/**
 * A temporary session for one test case of an eval run.
 *
 * The file sandbox, and with it the readFile tool an agent uses to open its
 * skills, exists only for a session (convert-exulu-tools-to-ai-sdk-tools.ts).
 * Eval runs had none, so an agent with skills was told in its system prompt
 * to read them and had no tool to do it: it answered without its skills, or
 * called readFile and failed the case (found 2026-12-17). Routine runs solved
 * the same problem with a run session (routines/run-session.ts); an eval case
 * gets one too, but only for the length of the run: the answer is stored on
 * the eval result, so the session, its messages and its sandbox folder are
 * removed afterwards.
 *
 * `run` is set (to the eval run) so the chat history, which lists run = null,
 * never shows the session while it exists. The metadata carries no
 * job_result_id, so it is not treated as a routine run session.
 */

import { InvalidToolInputError, NoSuchToolError } from "ai";

export async function withEvalCaseSession<T>(
  db: any,
  opts: {
    agentId: string;
    userId: number;
    evalRunId: string;
    testCaseId: string;
    title: string;
  },
  generate: (sessionId: string) => Promise<T>,
  disposeSandbox?: (sessionId: string) => Promise<void>,
): Promise<T> {
  const inserted = await db
    .from("agent_sessions")
    .insert({
      agent: opts.agentId,
      user: opts.userId,
      created_by: opts.userId,
      title: opts.title,
      rights_mode: "private",
      run: opts.evalRunId,
      metadata: { eval_run_id: opts.evalRunId, test_case_id: opts.testCaseId },
    })
    .returning("id");
  const sessionId: string = inserted[0].id;

  try {
    return await generate(sessionId);
  } finally {
    // Each step on its own: a failed cleanup must not replace the run's result
    // or keep the later steps from running.
    const steps: [string, () => Promise<unknown>][] = [
      ["messages", () => db.from("agent_messages").where({ session: sessionId }).delete()],
      ["session", () => db.from("agent_sessions").where({ id: sessionId }).delete()],
      ["sandbox", async () => disposeSandbox?.(sessionId)],
    ];
    for (const [what, step] of steps) {
      try {
        await step();
      } catch (error) {
        console.error(`[EXULU] could not remove the ${what} of eval case session ${sessionId}.`, error);
      }
    }
  }
}

/**
 * A tool call the model got wrong: a tool that does not exist, or input that
 * does not match the tool's schema. The AI SDK reports it back to the model as
 * a tool error and the turn goes on, so the model can correct itself, as it
 * does in a chat. An eval grades the final answer; such a call must not fail
 * the case.
 */
export const isRecoverableToolCallError = (error: unknown): boolean =>
  NoSuchToolError.isInstance(error) || InvalidToolInputError.isInstance(error);

/**
 * The check for one step. The SDK reports the same wrong call twice: first as
 * the error object, then again, for the tool's (missing) output, as that
 * error's bare message text. The second report is recognised by the message of
 * a call already accepted as recoverable (found with a provoked routine run,
 * 2026-12-17: the object was tolerated and the text still failed the step).
 */
export const createToolCallErrorTolerance = (): ((error: unknown) => boolean) => {
  const seen = new Set<string>();
  return (error) => {
    if (isRecoverableToolCallError(error)) {
      seen.add((error as Error).message);
      return true;
    }
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
    return message !== undefined && seen.has(message);
  };
};
