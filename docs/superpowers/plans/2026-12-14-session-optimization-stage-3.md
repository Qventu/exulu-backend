# Session Optimization Stage 3 (Energy Estimate) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show, next to the saved-token figures, an estimated range of electricity saved, always labelled as an estimate, with a note on how it is calculated.

**Architecture:** At the end of each chat turn the saved input tokens are split into "fresh" and "from cache" by the cache share observed on that turn, multiplied by a versioned coefficient table (low and high, per model class), and written as two tracking counters in milliwatt-hours. The savings query sums them; the admin page shows the range. Past periods keep the values they were written with, so a new table version changes future figures only.

**Tech Stack:** TypeScript, knex/Postgres (`tracking` table, existing columns), GraphQL SDL in template literals, Jest (`--maxWorkers=2`); frontend Next.js, Apollo Client 3, next-intl, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-12-session-optimization-design.md`, section "Stage 3: Energy estimate". Coefficient table approved by Daniel on 2026-12-14 (values below).

**Scope (my calls):** the range is shown on the Session optimization page only (the spec also names the usage dashboard: later, if wanted). No CO2, no equivalents ("x households"). The utility model does not enter the estimate (it saves cost, not tokens).

**Worktrees:** backend `../backend-session-optimization-3`, frontend `../frontend-session-optimization-3`, branch `feature/session-optimization-stage-3`, based on `develop` and `main`.

## Global Constraints

- The estimate is an Enterprise feature: written and returned only when `sessionOptimizationLicensed()`; unlicensed, the fields are 0 and the page shows nothing about energy.
- Never present the figure as measured: every user-visible mention carries "estimate" / "Schätzung" and shows a range, never one number.
- Coefficients, Wh per million saved input tokens, table version 1:

  | Class | fresh low | fresh high | cached low | cached high |
  |---|---|---|---|---|
  | `large` | 10 | 150 | 0 | 15 |
  | `small` | 2 | 40 | 0 | 4 |
  | `unknown` | 2 | 150 | 0 | 15 |

- Model class from the model id, case-insensitive: contains `haiku`, `flash`, `mini`, `nano` or `lite` -> `small`; otherwise contains `opus`, `sonnet`, `gemini` (any remaining Gemini, e.g. Pro), `gpt` or `claude` -> `large`; everything else, and an empty id -> `unknown`.
- A failure in the energy code must never fail a chat turn or the savings query: catch, log once (no user data), write or return nothing for energy.
- Backend typecheck count stays exactly 8, same error identities. Jest with `--maxWorkers=2`. Known failing suites stay as they are.
- No model calls, no database connections, no customer content in tests.
- Frontend: no violet; figures use `text-success` or muted text, never `primary`. Every string in `messages/en.json` and `messages/de.json`; `node scripts/check-messages.js` passes.
- Commit on the feature branch; no push, no merge.

## Review Focus

1. A turn whose usage reports no cached-token figure: all saved tokens count as fresh (documented in the note as the cautious choice for the high value).
2. Cached tokens above input tokens, negative or non-finite numbers: the cache share is clamped to 0..1 and nothing is NaN.
3. A turn with 0 saved tokens or optimization off: no energy rows are written.
4. Very large totals: values are integers in mWh; sums in the query are read as numbers from strings (Postgres returns bigint sums as strings).
5. A model id like `claude-auto` (router alias) or `(none)`: classed as documented, never a crash.

---

### Task 1: Backend: coefficients, write path, read path

**Files:**
- Create: `ee/session-optimization/energy.ts`, `ee/session-optimization/energy.test.ts`
- Modify: `src/exulu/optimization-ledger.ts` (`recordLedgerStatistics`), `src/exulu/routes.ts` (the call near line 1253: pass the model id and the turn's cached input tokens), `ee/session-optimization/savings.ts`, `src/graphql/schemas/index.ts` (`SessionOptimizationSavings`)
- Test: `src/exulu/optimization-ledger.test.ts`, `ee/session-optimization/savings.test.ts`

**Interfaces:**
- Produces:
  - `ENERGY_TABLE_VERSION = 1`
  - `type ModelClass = "large" | "small" | "unknown"`; `modelClass(modelId: string | null | undefined): ModelClass`
  - `ENERGY_COEFFICIENTS: Readonly<Record<ModelClass, { freshLow: number; freshHigh: number; cachedLow: number; cachedHigh: number }>>` (frozen, values above)
  - `estimateEnergyMilliWh(input: { savedTokens: number; inputTokens: number; cachedInputTokens?: number; modelId?: string | null }): { lowMilliWh: number; highMilliWh: number } | undefined` — `undefined` when `savedTokens` is not a finite number above 0. `share = clamp(cachedInputTokens / inputTokens, 0, 1)`, 0 when either is missing or not finite or `inputTokens <= 0`. `cached = savedTokens * share`, `fresh = savedTokens - cached`. `low = round((fresh * freshLow + cached * cachedLow) / 1000)`, `high = round((fresh * freshHigh + cached * cachedHigh) / 1000)` (Wh per million tokens times tokens = micro-Wh; divided by 1000 = mWh).
  - Tracking names `ENERGY_LOW_STATISTIC = "optimization_energy_mwh_low"`, `ENERGY_HIGH_STATISTIC = "optimization_energy_mwh_high"`, label `<agentId>:v<ENERGY_TABLE_VERSION>`.
  - `recordLedgerStatistics` gains optional `modelId?: string | null`, `cachedInputTokens?: number`, `energyLicensed?: boolean`. When `energyLicensed` and the saved-token counters are written (existing rule: only with a positive `inputTokens`), it also writes the two energy rows for the turn's total saved tokens, when the estimate is defined and `highMilliWh > 0`.
  - `readSavings` result gains `energyLowWh: number`, `energyHighWh: number`, `energyTableVersion: number`; sums over all versions' rows for the period (label prefix `<agentId>:` when an agent is given), divided by 1000; 0 when unlicensed. GraphQL: `energyLowWh: Float!`, `energyHighWh: Float!`, `energyTableVersion: Int!`.

- [ ] **Step 1: Failing tests.** `energy.test.ts`: class table (`claude-sonnet-5` large, `claude-haiku-4-5` small, `vertex-gemini-3.5-flash` small, `gemini-3.1-flash-lite` small, `gemini-3-pro` large, `gpt-5-mini` small, `claude-auto` large, `""`/`null`/`"(none)"`/`llama-3` unknown); `estimateEnergyMilliWh({ savedTokens: 1_000_000, inputTokens: 2_000_000, modelId: "claude-sonnet-5" })` = `{ lowMilliWh: 10_000, highMilliWh: 150_000 }`; same with `cachedInputTokens: 1_000_000` (share 0.5) = `{ lowMilliWh: 5_000, highMilliWh: 82_500 }`; small class without cache = `{ 2_000, 40_000 }`; `cachedInputTokens` above `inputTokens` clamps to share 1 (`{ 0, 15_000 }` for large); `savedTokens` 0, negative, NaN -> `undefined`; `inputTokens` 0 or NaN -> share 0. Ledger test: with `energyLicensed: true` two rows with the names, label `<agentId>:v1` and totals above are written; none without the flag, none without `inputTokens`, none for 0 saved; a throwing estimate (mock) writes the token rows and no energy rows and does not reject. Savings test: sums rows across `:v1` and `:v2` labels, respects the agent prefix, returns 0 and the current version when no rows exist, converts string sums.
- [ ] **Step 2: Run** `npx jest ee/session-optimization src/exulu/optimization-ledger --maxWorkers=2`; the new cases fail.
- [ ] **Step 3: Implement.** In `routes.ts` pass the turn's model id and cached input tokens from the same usage/metadata object that supplies `inputTokens` (find the field the AI SDK reports for cache reads there; if the metadata does not carry it, pass `undefined` and say so in the report), and `energyLicensed: sessionOptimizationLicensed()`.
- [ ] **Step 4: Run** the same command (pass apart from known failures), `npm run type-check` (exactly 8).
- [ ] **Step 5: Commit** `feat(session-optimization): energy estimate from saved tokens`.

### Task 2: Frontend: the range and the note

**Files (frontend worktree):**
- Modify: `app/(application)/session-optimization/queries.ts`, `types.ts`, `hooks.ts`, `components/optimization-page.tsx`, `lib/demo/resolvers.ts`, `messages/en.json`, `messages/de.json`
- Create: `app/(application)/session-optimization/components/energy-estimate.tsx` and its test; `app/(application)/session-optimization/format-energy.ts` and its test

**Interfaces:**
- Consumes: `energyLowWh: Float!`, `energyHighWh: Float!`, `energyTableVersion: Int!` on the savings query.
- Produces: `formatEnergyRange(lowWh: number, highWh: number, locale: string): string` — both numbers in one unit: kWh when `highWh >= 1000`, otherwise Wh; at most two significant decimals below 10, none from 100 up; locale number format; an en dash between the numbers; e.g. `0.7–10 kWh`, `120–850 Wh`, de: `0,7–10 kWh`.

What the user sees, under the existing "Last 30 days" token figure:

```
Last 30 days:  -38 % input tokens  ·  approx. 0.7–10 kWh electricity saved (estimate)
v How is this calculated?
  Saved input tokens are multiplied by a low and a high value of electricity
  per token for the model class in use. Tokens that would have come from the
  provider's cache count with a much lower value.
  · No provider publishes electricity per token. The values come from
    measurements on open models and from published per-request figures.
  · No measured value exists for cached tokens; 0 to 10 % of the fresh value
    is assumed.
  · Counted from the day this figure was introduced; earlier savings are
    not included.
  · Table version 1.
```

- The line and the note are hidden when `energyHighWh` is 0 or the instance is unlicensed.
- The note is collapsed by default, uses the page's existing disclosure pattern, and is keyboard-operable.

- [ ] **Step 1: Failing tests:** `formatEnergyRange` cases (`(0.7, 10, "en")`, `(120, 850, "en")`, `(700, 10000, "de")` -> `0,7–10 kWh`, `(0, 0.4, "en")` -> `0–0.4 Wh`); the component renders the range with the word "estimate"/"Schätzung", hides itself at 0, shows the table version in the note, and the note toggles; the hook passes the three fields through; the demo resolver returns them.
- [ ] **Step 2: Run** `npx vitest run "app/(application)/session-optimization" lib/demo`; fails.
- [ ] **Step 3: Implement**, both languages (German plain, no jargon).
- [ ] **Step 4: Run** the same tests (pass), `node scripts/check-messages.js`, `npx tsc --noEmit` (only the known errors), eslint on touched files.
- [ ] **Step 5: Commit** `feat(session-optimization): show the estimated electricity saved`.

### Task 3: Documentation

**Files:** `mintlify-docs/administration/session-optimization.mdx`, `docs/superpowers/specs/2026-12-12-session-optimization-design.md`

- [ ] **Step 1:** user docs: a section "Estimated electricity saved": what is shown, that it is an estimate and a range, the coefficient table with its sources, the limits (no provider figures, open-model measurements, modelled values for closed models, no measured value for cached tokens, input tokens only), that the figures start with the release and are small in absolute terms (a worked example), that a new table version changes future figures only. Remove "an estimate of energy saved" from the planned items.
- [ ] **Step 2:** spec: section "Stage 3 as built" with the approved table, the derivation of each bound and the sources, the storage format (mWh counters, label with version), deviations (page only, no usage dashboard).
- [ ] **Step 3: Commit** `docs(session-optimization): energy estimate`.

## Self-review notes

- Spec Stage 3 bullets: input split by observed cache share (Task 1), versioned table with low/high per class and sources (Task 1, Task 3), range in kWh labelled as estimate with a "How is this calculated?" note (Task 2), past periods keep their version (values stored at write time, version in the label). Deviation: shown on the optimization page only.
