/**
 * How an action that changes data behaves in this turn, as the end of a description
 * sentence ("… changes data and <phrase>"). The mode is the turn's ChangingActions
 * (tool.ts): "ask" asks the person first, "auto" (a routine set to approve its tools)
 * runs without asking, "refuse" (nobody can approve) cannot run.
 *
 * In its own file because the system prompt uses it, and the system prompt must not
 * reach storage or the database through load.ts (scripts/replay-eval/import-graph.test.ts).
 */
export const changingActionPhrase = (mode: "ask" | "auto" | "refuse"): string =>
  mode === "ask"
    ? "asks the person first"
    : mode === "auto"
      ? "runs without asking in this routine"
      : "cannot run here because nobody can approve it";
