/**
 * The decision the agent run and compaction routes make for the Sidekick,
 * kept pure so it can be tested without building the routes.
 */
import type { User } from "@EXULU_TYPES/models/user";

import { canUseSidekick, SIDEKICK_AGENT_ID } from "./access";

export type SidekickRunGateResult = { ok: true; modelId?: string } | { ok: false; status: 403 | 400; detail: string };

export const SIDEKICK_NO_ACCESS = "You don't have access to the Sidekick.";
export const SIDEKICK_NO_MODEL = "Choose a model for the Sidekick.";

export const sidekickRunGate = (input: {
  agentId: string;
  user?: User;
  publicSurface: boolean;
  overrideModelId?: string;
  recommendedModel?: string;
}): SidekickRunGateResult => {
  if (input.agentId !== SIDEKICK_AGENT_ID) return { ok: true };
  if (input.publicSurface || !canUseSidekick(input.user)) {
    return { ok: false, status: 403, detail: SIDEKICK_NO_ACCESS };
  }
  const modelId = input.overrideModelId || input.recommendedModel;
  if (!modelId) return { ok: false, status: 400, detail: SIDEKICK_NO_MODEL };
  return { ok: true, modelId };
};

/** agentById / agentByIds: the Sidekick is invisible to anyone who may not use it. */
export const hidesSidekick = (agentId: string | undefined, user?: User): boolean =>
  agentId === SIDEKICK_AGENT_ID && !canUseSidekick(user);

/** Background runs (routines, evals): the Sidekick only ever answers a person in the app. */
export const refuseSidekickJob = (agentId: string | undefined, job: string): void => {
  if (agentId === SIDEKICK_AGENT_ID) throw new Error(`The Sidekick cannot run as part of ${job}.`);
};

/** Wraps an agent loader so the Sidekick is never found (channels). */
export const withoutSidekick =
  <T>(load: (id: string) => Promise<T | undefined>) =>
  async (id: string): Promise<T | undefined> =>
    id === SIDEKICK_AGENT_ID ? undefined : load(id);
