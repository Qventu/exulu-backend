import { UTILITY_CALLS_STATISTIC } from "@EE/session-optimization/utility-model";
import {
  ENERGY_HIGH_STATISTIC,
  ENERGY_LOW_STATISTIC,
  ENERGY_TABLE_VERSION,
  estimateEnergyMilliWh,
} from "@EE/session-optimization/energy";
import { asSchema } from "ai";
import { estimateTokens } from "./context-budget";
import type { PrepareStepFn } from "./context-guard";
import type { STATISTICS_LABELS } from "@EXULU_TYPES/statistics.ts";
import { STATISTICS_TYPE_ENUM, type STATISTICS_TYPE } from "@EXULU_TYPES/enums/statistics.ts";


/** Written onto the assistant message's metadata when a turn finishes. */
export type OptimizationMetadata = {
  /** Stage 1: always false (no switch yet). */
  enabled: boolean;
  /** measure id -> estimated tokens saved this turn. */
  saved: Record<string, number>;
  systemTokens: number;
  toolTokens: number;
  steps: number;
  /** Auxiliary model calls moved onto the utility model this turn. Calls, not tokens. */
  utilityCalls: number;
};

export type TurnLedger = {
  setSizes(sizes: { systemTokens: number; toolTokens: number }): void;
  /**
   * Content removed from the request from now on, re-counted on every later step.
   * With a `key` (e.g. a tool call id) a repeated call REPLACES the earlier amount
   * instead of adding to it: the SDK may run toModelOutput more than once for the
   * same tool result in one turn. A keyed amount of 0 resets that key (a measure with nothing to
   * save on this step must clear what an earlier step set); an unkeyed 0, a negative or a
   * non-finite amount is ignored.
   */
  addResident(measure: string, savedTokens: number, key?: string): void;
  /** Called once per model request. Adds every resident amount to the totals. */
  onStep(): void;
  /** Auxiliary model calls that ran on the utility model. Non-positive and non-finite counts are ignored. */
  addCalls(count: number): void;
  snapshot(enabled: boolean): OptimizationMetadata;
};

export function createTurnLedger(): TurnLedger {
  const resident = new Map<string, Map<string, number>>();
  const saved: Record<string, number> = {};
  let anonymous = 0;
  let steps = 0;
  let systemTokens = 0;
  let toolTokens = 0;
  let utilityCalls = 0;
  return {
    setSizes(sizes) {
      systemTokens = sizes.systemTokens;
      toolTokens = sizes.toolTokens;
    },
    addResident(measure, savedTokens, key) {
      if (!Number.isFinite(savedTokens) || savedTokens < 0) return;
      if (savedTokens === 0) {
        // A keyed zero resets an earlier amount; an unkeyed or unknown one is nothing.
        const existing = key === undefined ? undefined : resident.get(measure);
        if (existing?.has(key as string)) existing.set(key as string, 0);
        return;
      }
      let entries = resident.get(measure);
      if (!entries) resident.set(measure, (entries = new Map()));
      entries.set(key ?? `#${anonymous++}`, savedTokens);
    },
    onStep() {
      steps += 1;
      for (const [measure, entries] of resident) {
        let sum = 0;
        for (const n of entries.values()) sum += n;
        if (sum > 0) saved[measure] = (saved[measure] ?? 0) + sum;
      }
    },
    addCalls(count) {
      if (!Number.isFinite(count) || count <= 0) return;
      utilityCalls += Math.floor(count);
    },
    snapshot(enabled) {
      return { enabled, saved: { ...saved }, systemTokens, toolTokens, steps, utilityCalls };
    },
  };
}

/** Counts a model request; never alters it. */
export function ledgerStep(ledger: TurnLedger): PrepareStepFn {
  return () => {
    try {
      ledger.onStep();
    } catch (err) {
      console.error("[EXULU] optimization ledger step failed", err);
    }
    return undefined;
  };
}

/** The snapshot for the message metadata, or undefined (logged) if it cannot be taken. */
export function snapshotSafely(ledger: TurnLedger | undefined, enabled = false): OptimizationMetadata | undefined {
  if (!ledger) return undefined;
  try {
    return ledger.snapshot(enabled);
  } catch (err) {
    console.error("[EXULU] optimization ledger snapshot failed", err);
    return undefined;
  }
}

/** Estimated tokens of every tool's name, description and input JSON schema. */
export function estimateToolTokens(tools: Record<string, unknown>): number {
  try {
    const defs = Object.entries(tools).map(([name, t]) => {
      const tool = t as { description?: string; inputSchema?: unknown };
      let schema: unknown;
      try {
        schema = tool.inputSchema ? asSchema(tool.inputSchema as never).jsonSchema : undefined;
      } catch {
        schema = undefined;
      }
      return { name, description: tool.description, inputSchema: schema };
    });
    return estimateTokens(JSON.stringify(defs));
  } catch (err) {
    console.error("[EXULU] optimization ledger tool size failed", err);
    return 0;
  }
}

/**
 * One tracking counter per measure with something saved. Failures are logged and
 * swallowed: the ledger must never affect the chat turn.
 */
export async function recordLedgerStatistics(opts: {
  ledger: TurnLedger;
  agentId: string;
  trigger: STATISTICS_LABELS;
  /** The turn's input tokens: the denominator of the savings share. Without a positive figure nothing is written. */
  inputTokens?: number;
  /** The model id of the turn; classes the energy estimate. */
  modelId?: string | null;
  /** The turn's cached input tokens, when the usage reports them. */
  cachedInputTokens?: number;
  /** Write the energy estimate rows too (an Enterprise feature). */
  energyLicensed?: boolean;
  user?: number;
  role?: string;
  update: (statistic: {
    name: string;
    label: string;
    type: STATISTICS_TYPE;
    trigger: STATISTICS_LABELS;
    count: number;
    user?: number;
    role?: string;
  }) => Promise<unknown>;
}): Promise<void> {
  try {
    const { saved, utilityCalls } = opts.ledger.snapshot(false);
    // Moved calls are independent of the token counters: they are written even without an input-token figure.
    const callsCounter =
      utilityCalls > 0
        ? [
            opts.update({
              name: UTILITY_CALLS_STATISTIC,
              label: opts.agentId,
              type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
              trigger: opts.trigger,
              count: utilityCalls,
              user: opts.user,
              role: opts.role,
            }),
          ]
        : [];
    const inputTokens = opts.inputTokens;
    // Saved counters and their denominator must cover the same turns: without a usable
    // input-token count the turn is not counted at all.
    if (typeof inputTokens !== "number" || !Number.isFinite(inputTokens) || inputTokens <= 0) {
      await Promise.all(callsCounter);
      return;
    }
    const inputCounter = [
      opts.update({
        name: "optimization_input_tokens",
        label: opts.agentId,
        type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
        trigger: opts.trigger,
        count: inputTokens,
        user: opts.user,
        role: opts.role,
      }),
    ];
    // The energy estimate must never cost the token counters: any failure leaves it out.
    let energyCounters: Promise<unknown>[] = [];
    if (opts.energyLicensed) {
      try {
        const savedTotal = Object.values(saved).reduce((sum, n) => sum + (n > 0 ? n : 0), 0);
        const estimate = estimateEnergyMilliWh({
          savedTokens: savedTotal,
          inputTokens,
          cachedInputTokens: opts.cachedInputTokens,
          modelId: opts.modelId,
        });
        if (estimate && estimate.highMilliWh > 0) {
          const label = `${opts.agentId}:v${ENERGY_TABLE_VERSION}`;
          const row = (name: string, count: number) =>
            opts.update({
              name,
              label,
              type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
              trigger: opts.trigger,
              count,
              user: opts.user,
              role: opts.role,
            });
          energyCounters = [row(ENERGY_LOW_STATISTIC, estimate.lowMilliWh), row(ENERGY_HIGH_STATISTIC, estimate.highMilliWh)];
        }
      } catch (err) {
        console.error("[EXULU] optimization energy estimate failed", err);
      }
    }
    await Promise.all([
      ...callsCounter,
      ...inputCounter,
      ...energyCounters,
      ...Object.entries(saved)
        .filter(([, n]) => n > 0)
        .map(([measure, n]) =>
          opts.update({
            name: "optimization_saved_tokens",
            label: `${opts.agentId}:${measure}`,
            type: STATISTICS_TYPE_ENUM.AGENT_RUN as STATISTICS_TYPE,
            trigger: opts.trigger,
            count: n,
            user: opts.user,
            role: opts.role,
          }),
        ),
    ]);
  } catch (err) {
    console.error("[EXULU] optimization ledger statistics failed", err);
  }
}
