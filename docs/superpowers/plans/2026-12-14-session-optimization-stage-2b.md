# Session Optimization Stage 2b Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add two measures to the session-optimization switch: shortening tool outputs of older turns, and a cheaper utility model for auxiliary calls.

**Architecture:** "Old tool outputs" is a pure transform over the converted model messages, applied once per turn before `streamText`, with a turn boundary that moves in batches so the prompt prefix stays cacheable. "Utility model" is a model id in the measure values that fills in where neither the search tool nor the caller names one; it removes no tokens and is counted as calls. Both hang on the existing `ResolvedOptimization`, the turn ledger and the existing settings UI.

**Tech Stack:** TypeScript, Vercel AI SDK `ai@6`, knex/Postgres, GraphQL SDL in template literals, Jest (`--maxWorkers=2`); frontend Next.js, Apollo Client 3, react-hook-form, next-intl, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-12-session-optimization-design.md` (section "Stage 2", rows 3 and 6 of the measure table; sections "Stage 2a as built" and "Stage 2a evaluation" for what exists).

**Scope (my call, from offline evidence on the recorded fixtures, 2026-12-14):**

- In: "Old tool outputs" and "Utility model".
- Out, "Stored reasoning": stored reasoning is 0.0 % of history in all four fixture sets (1 of 597 fixtures has any). The measure would save nothing today. Moved to the roadmap.
- Out, "Earlier summarizing": histories are 40k to 220k tokens at the median, 150k to 290k at the 90th percentile, against context windows of 1M for the Gemini models in use. A threshold in percent of the window (spec: 40 %) would almost never fire. The unit of the control is Daniel's decision; the measure becomes plan 2c.
- Evidence for "Old tool outputs": in the late-turn fixtures, tool outputs four or more turns old are about 45 % of the stored history at both ALGI and Newlift (raw stored size, before Stage 1 slimming).

**Worktrees:** backend `../backend-session-optimization-2b`, branch `feature/session-optimization-stage-2b`, based on `feature/session-optimization-stage-2a` at `ebe60176` (develop `b89031d6` plus the identifier-rule commit). Frontend `../frontend-session-optimization-2b`, same branch name, based on `main` at `1efebd1b`. `node_modules` symlinked from the primary checkouts.

## Global Constraints

- Measures change only what is sent to the model. Stored messages are never rewritten: in `generateStream` the variable `messages` is returned as `originalMessages` and re-saved with merge on `message_id`; a transform must not reassign it.
- Deterministic and monotone: the same history gives the same bytes on every step of a turn, and a part once shortened stays shortened on later turns.
- Unlicensed, switch off, or agent excluded: the request is byte-identical to today's.
- A measure that throws must not fail the turn: catch, log once, send the unmodified messages.
- Backend typecheck count stays exactly 8, same error identities (auth/flow.ts ×2, auth/validate.ts ×2, openai-transformer.ts ×2, convert-exulu-tools-to-ai-sdk-tools.ts ×2).
- Jest with `--maxWorkers=2`. Known failing suites on develop stay as they are: compact-session, resolve-context-window, skill-env/inventory, skills/skill-access.
- No model calls, no database connections and no customer content in tests or in implementer output. Fixtures and results live in `~/exulu-replay/`, outside the repos.
- Schema changes only through `core-schema.ts`; this plan needs none.
- Frontend: no violet. Savings use `text-success`, warnings `text-warning`. Every string in `messages/en.json` and `messages/de.json`; `node scripts/check-messages.js` passes.
- Commit on the feature branch after each task; no push, no merge.
- Replay arms must stay free of DB imports (`scripts/replay-eval/import-graph.test.ts`).

## Review Focus

1. A session with a compaction checkpoint: the checkpoint is a `role: "user"` message; it counts as one turn and is never shortened.
2. An old search result that the repeated-hits measure would otherwise use as the "earlier hit": once shortened it must not be the target of a `same_as` reference.
3. An old tool output that carries a session-file notice ("The FULL output is saved as session file …"): the notice survives the shortening.
4. A utility model id that no longer exists or that the user may not use: the call falls back to the agent's model, the turn does not fail.
5. An agent whose search tool already sets `utility_model`: the tool's value wins and no call is counted as moved.

---

### Task 1: Measure values and settings surface

**Files:**
- Modify: `ee/session-optimization/measures.ts`, `ee/session-optimization/settings.ts`, `src/graphql/schemas/index.ts` (types `SessionOptimizationMeasures`, `SessionOptimizationMeasuresInput`, `SessionOptimizationInfo`), `src/graphql/mutations/session-optimization-input.ts`
- Test: `ee/session-optimization/measures.test.ts`, `ee/session-optimization/settings.test.ts`, `ee/session-optimization/savings.test.ts`

**Interfaces:**
- Produces:
  - `MeasureId` gains `"old_tool_outputs"`; `SWITCHABLE_MEASURES = ["search_result_cap", "dedupe_search_hits", "old_tool_outputs"]`.
  - `MeasureValues` gains `old_tool_outputs_enabled: boolean`, `old_tool_outputs_turns: number`, `utility_model: string`.
  - `DEFAULT_MEASURES` gains `old_tool_outputs_enabled: true` (provisional until Task 7), `old_tool_outputs_turns: 3`, `utility_model: ""`.
  - `TURNS_RANGE = { min: 1, max: 10, step: 1 } as const`.
  - GraphQL: the three fields on both measure types (`Boolean`, `Int`, `String`); `turnsRange: SessionOptimizationRange!` next to `capRange`.

- [ ] **Step 1: Failing tests** in `measures.test.ts`: the exact new `DEFAULT_MEASURES`; `parseMeasureValues({ old_tool_outputs_turns: 0 })` gives 1, `42` gives 10, `2.6` gives 3, `"3"` is dropped; `utility_model` keeps a trimmed string of at most 200 characters, drops non-strings, and `"  "` becomes `""`; unknown keys are still dropped.
- [ ] **Step 2: Run** `npx jest ee/session-optimization --maxWorkers=2`; the new cases fail.
- [ ] **Step 3: Implement** the additions; `buildSessionOptimizationInfo` returns `turnsRange`; SDL and the input parser carry the three fields.
- [ ] **Step 4: Run** the same command (pass) and `npx tsc --noEmit -p . | grep -c "error TS"` (8).
- [ ] **Step 5: Commit** `feat(session-optimization): measure values for old tool outputs and the utility model`.

### Task 2: `collapseOldToolOutputs` (pure)

**Files:**
- Create: `ee/session-optimization/collapse-old-tool-outputs.ts`
- Test: `ee/session-optimization/collapse-old-tool-outputs.test.ts`

**Interfaces:**
- Produces:
  - `collapseOldToolOutputs(messages: ModelMessage[], options: { keepTurns: number }): { messages: ModelMessage[]; savedChars: number; collapsed: number }`
  - `COLLAPSE_BATCH_TURNS = 3`, `COLLAPSE_MIN_CHARS = 1200`, `COLLAPSE_PREVIEW_CHARS = 400`, `HIT_PREVIEW_CHARS = 200`
  - `COLLAPSE_NOTE = "Shortened by session optimization because this output is from an earlier turn. Call the tool again if you need the full output."`

Rules the tests pin:

- A turn starts at every `role: "user"` message. With `T` turns in `messages`, `boundary = floor((T - keepTurns) / COLLAPSE_BATCH_TURNS) * COLLAPSE_BATCH_TURNS`. Tool results in turns `1..boundary` are candidates; `boundary <= 0` changes nothing. So with `keepTurns: 3` nothing is shortened before turn 6, and turns 1 to 3 are shortened from turn 6 to turn 8.
- Only `tool-result` parts of `role: "tool"` messages whose text (`output.value`, JSON-stringified when not a string) is longer than `COLLAPSE_MIN_CHARS` are touched.
- A search result (the shape `parseSearchResult` in `dedupe-search-hits.ts` recognises; export and reuse it, do not copy it) keeps its top-level keys; every hit becomes `{ collapsed: true, ...citation fields, preview: first HIT_PREVIEW_CHARS of chunk_content }`, a `same_as` reference stays as it is, and the result gains `collapsed_note: COLLAPSE_NOTE`. Citation fields are the exported `CITATION_FIELDS` of that module.
- Any other output becomes `{ type: "text", value: first COLLAPSE_PREVIEW_CHARS + " …[" + COLLAPSE_NOTE + "]" }`.
- If the shortened text is not shorter than the original, the part is left alone.
- Idempotent: a second pass returns the same messages and `savedChars: 0` for already shortened parts. Input messages are not mutated.

- [ ] **Step 1: Failing tests:** boundary table for `keepTurns: 3` with T = 5, 6, 8, 9 and `keepTurns: 1` with T = 3, 4; a compaction checkpoint as first user message counts as turn 1; search result keeps `chunk_id`/`item_name`, loses `chunk_content`, has `collapsed: true` and a 200-character preview; a non-search output of 5,000 characters becomes 400 + note; an output of 1,000 characters is untouched; a session-file notice in the first 400 characters survives; idempotence; no mutation; `savedChars` equals the difference in text length.
- [ ] **Step 2: Run** `npx jest ee/session-optimization/collapse-old-tool-outputs --maxWorkers=2`; fails with "module not found".
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** (pass), typecheck 8.
- [ ] **Step 5: Commit** `feat(session-optimization): shorten tool outputs of older turns`.

### Task 3: Repeated hits ignore shortened hits

**Files:**
- Modify: `ee/session-optimization/dedupe-search-hits.ts`
- Test: `ee/session-optimization/dedupe-search-hits.test.ts`

**Interfaces:**
- Consumes: the hit shape of Task 2 (`collapsed: true`, no `chunk_content`).
- Produces: `parseSearchResult` and `CITATION_FIELDS` exported; `parseSearchResult` accepts hits with `collapsed: true`.

- [ ] **Step 1: Failing tests:** a shortened hit gets no `hit_ref`, is never the target of a reference, and is passed through unchanged; a later full hit with the same content as a shortened one stays in full and becomes the tagged original for repeats after it; a result made only of shortened hits is returned byte-identical; existing tests stay green.
- [ ] **Step 2: Run** `npx jest ee/session-optimization/dedupe-search-hits --maxWorkers=2`; new cases fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** (pass), typecheck 8.
- [ ] **Step 5: Commit** `feat(session-optimization): repeated-hit references never point at shortened hits`.

### Task 4: Wire "old tool outputs" into the chat turn

**Files:**
- Modify: `src/exulu/generate-stream.ts` (the `convertToModelMessages` call near line 1102)
- Test: `src/exulu/session-optimization-wiring.test.ts`

**Interfaces:**
- Consumes: `collapseOldToolOutputs`, `optimization.measures.old_tool_outputs_enabled`, `old_tool_outputs_turns`, `ledger.addResident`, `tokensForChars`.
- Produces: ledger measure id `"old_tool_outputs"`, key `"collapse"`.

Applied to the converted model messages, once per turn, before `streamText` and therefore before every prepare step. Not a prepare step: the initial messages are the same on every step of the turn. `messages` (the UI messages) is not reassigned. Wrapped in try/catch with one `console.error` and the unmodified messages as fallback.

- [ ] **Step 1: Failing tests** in the wiring suite (same fakes as the existing cases): with the measure on and a 7-turn history, the model receives shortened outputs for turns 1 to 3 and the ledger snapshot has `saved.old_tool_outputs > 0`; with the switch off, unlicensed or `old_tool_outputs_enabled: false` the request is identical to the one without the measure; `originalMessages` still holds the full outputs; a throwing transform (mocked) leaves the turn running with full outputs.
- [ ] **Step 2: Run** `npx jest src/exulu/session-optimization-wiring --maxWorkers=2`; fails.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx jest src/exulu ee/session-optimization --maxWorkers=2` (only the known failures), typecheck 8.
- [ ] **Step 5: Commit** `feat(session-optimization): apply old-tool-output shortening per turn`.

### Task 5: Utility model

**Files:**
- Create: `ee/session-optimization/utility-model.ts`
- Modify: `ee/agentic-retrieval/pipeline/index.ts` (resolution near lines 360-375), `src/exulu/convert-exulu-tools-to-ai-sdk-tools.ts` (hooks object that already carries `retrievalCapTokens`), `src/exulu/generate-stream.ts` (task label near line 888, hooks near line 1030), `src/exulu/routes.ts` (suggestions route near line 1553, `recordLedgerStatistics` call), `src/exulu/optimization-ledger.ts`, `ee/session-optimization/savings.ts`, `src/graphql/schemas/index.ts` (`SessionOptimizationSavings`)
- Test: `ee/session-optimization/utility-model.test.ts`, `src/exulu/optimization-ledger.test.ts`, `ee/session-optimization/savings.test.ts`, the pipeline's existing config/resolution test

**Interfaces:**
- Produces:
  - `utilityModelId(optimization: ResolvedOptimization): string | undefined` — the trimmed `utility_model` when `optimization.enabled`, else `undefined`.
  - `resolveUtilityModel<M>(input: { modelId: string | undefined; fallback: M; resolve: (modelId: string) => Promise<M> }): Promise<{ model: M; moved: boolean }>` — `fallback` and `moved: false` when `modelId` is undefined or `resolve` throws (one `console.warn`, without the key or the user).
  - Tool hooks gain `utilityModelId?: string` and `onUtilityCalls?: (count: number) => void`.
  - `TurnLedger.addCalls(count: number): void`; `snapshot()` gains `utilityCalls: number`.
  - `recordLedgerStatistics` writes `name: "optimization_utility_calls"`, `label: <agentId>`, when `utilityCalls > 0` (independent of `inputTokens`).
  - `readSavings` result and GraphQL `SessionOptimizationSavings` gain `utilityCalls: Int!`. It is not part of `savedTokens` or `savedShare`.

Behaviour:

- Search pipeline: when the tool's own `utility_model` is empty and `hooks.utilityModelId` is set, the pipeline's micro-calls use that model (resolved with the same `resolveModel({ modelId, user, rbacBypass: true })` call the tool setting uses). After the pipeline run, `onUtilityCalls(n)` reports the number of micro-calls that ran on it. A tool-level `utility_model` wins and reports nothing.
- Task label (`setSessionCurrentTask`): uses the utility model when set; counts 1.
- Follow-up suggestions route: resolves the optimization for the agent the same way the chat route does (licence, instance setting, agent setting; fallback off on error), uses the utility model when set, and writes one `optimization_utility_calls` row.
- Compaction, claim check and output-schema shaping are not touched.

- [ ] **Step 1: Failing tests:** `utilityModelId` (off → undefined, on with `""` → undefined, on with id → id); `resolveUtilityModel` (no id, resolve ok, resolve throws); ledger `addCalls` sums and ignores non-positive and non-finite counts; `recordLedgerStatistics` writes the calls row without `inputTokens` and writes none for 0; `readSavings` returns `utilityCalls` and leaves `savedTokens` unchanged by it; pipeline: tool value wins, optimization value fills in, failing resolve falls back to the chat model and reports 0.
- [ ] **Step 2: Run** `npx jest ee/session-optimization src/exulu/optimization-ledger ee/agentic-retrieval --maxWorkers=2`; new cases fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command (pass apart from known failures), typecheck 8.
- [ ] **Step 5: Commit** `feat(session-optimization): utility model for auxiliary calls, counted as calls`.

### Task 6: Frontend controls

**Files (frontend worktree):**
- Modify: `components/session-optimization/measure-controls.tsx`, `app/(application)/session-optimization/queries.ts`, `types.ts`, `hooks.ts`, `components/optimization-page.tsx`, `app/(application)/agents/edit/[id]/sections/session-optimization-model.ts`, `lib/demo/resolvers.ts`, `messages/en.json`, `messages/de.json`
- Test: the existing tests next to those files

**Interfaces:**
- Consumes: GraphQL fields of Tasks 1 and 5 (`old_tool_outputs_enabled`, `old_tool_outputs_turns`, `utility_model`, `turnsRange`, `utilityCalls`), the existing `litellmCatalog` query.

What the user sees, in `MeasureControls` (so the admin page and the agent section both get it):

```
History
 [x] Shorten tool outputs from earlier turns            -8 %
     Keep the last [ 3 ] turns in full
     Older outputs are shortened in groups of three turns, so a
     turn may stay in full a little longer than set here.
Auxiliary calls
 Utility model for search routing, suggestions and task labels
 [ Agent's own model          v ]              1,240 calls moved
 Search tools with their own utility model keep it.
```

- The number input is disabled while the checkbox is off; range from `turnsRange`.
- The model select lists `litellmCatalog` plus the first entry "Agent's own model" (`""`). A stored model that is no longer in the catalogue is shown as "<id> (not available)" in `text-warning`. Reuse the model select the agent editor already has; do not build a second one.
- `utilityCalls` is shown as a count, never as a percentage.

- [ ] **Step 1: Failing tests:** toggling the checkbox and changing the number produce the right mutation input; the select writes `""` for the first entry; an unavailable stored model renders the warning; the agent model serializer round-trips the three new fields in `own` mode and omits them in `inherit`.
- [ ] **Step 2: Run** `npx vitest run components/session-optimization app/\(application\)/session-optimization app/\(application\)/agents/edit`; fails.
- [ ] **Step 3: Implement**, both languages.
- [ ] **Step 4: Run** the same tests (pass), `node scripts/check-messages.js` (OK), `npx tsc --noEmit` (only the known `qrcode`/svg errors).
- [ ] **Step 5: Commit** `feat(session-optimization): history and utility-model controls`.

### Task 7: Replay arms, the free check, the evaluation

**Files:**
- Modify: `scripts/replay-eval/arms.ts`, `scripts/replay-eval/run.ts` (arm names)
- Test: `scripts/replay-eval/arms.test.ts`

**Interfaces:**
- Produces: arms `collapse3` (Stage 1 + repeated hits + old tool outputs with `keepTurns: 3`) and `collapse1` (`keepTurns: 1`), applied to the model messages at the point where `dedupe` is applied, old tool outputs first.

- [ ] **Step 1 (implementer): Failing tests** for both arms on a synthetic 7-turn fixture: turns 1 to 3 shortened for `collapse3`, turns 1 to 6 for `collapse1`, current turn never; the import-graph test stays green.
- [ ] **Step 2 (implementer): Implement, run** `npx jest scripts/replay-eval --maxWorkers=2`, typecheck 8, **commit** `feat(replay-eval): arms for old tool outputs`.
- [ ] **Step 3 (controller, free, no model calls):** on the late-turn and multi-turn fixtures, per arm: share of request characters saved against `dedupe`, and the share of recorded answers that cite a chunk whose only full copy is in a shortened result. Aggregates only. Record in the ledger.
- [ ] **Step 4 (controller, STOP for Daniel):** more late-turn fixtures are needed (today ALGI 57, Newlift 20; the rule asks for 150). Extraction with `--per-session 3` is a read-only query on both production databases through the tunnels. Report Step 3 and ask for: the go-ahead for the extraction, and an evaluation budget. Estimate: ALGI 150 fixtures about EUR 20; Newlift late-turn about EUR 1.20 per fixture on the recorded models (220k tokens per request, many on Claude), so 60 fixtures about EUR 70.
- [ ] **Step 5 (controller, after the go-ahead):** run `dedupe` against `collapse3`, sequentially, in the background, with the budget file capped at the agreed sum. If `collapse3` passes and budget remains, `collapse1` on ALGI.
- [ ] **Step 6:** set `DEFAULT_MEASURES.old_tool_outputs_enabled` and `old_tool_outputs_turns` to what passed (off if nothing passed), with the test; commit `feat(session-optimization): defaults for old tool outputs from the evaluation`.

### Task 8: Documentation

**Files:**
- Modify: `mintlify-docs/administration/session-optimization.mdx`, `docs/superpowers/specs/2026-12-12-session-optimization-design.md`

- [ ] **Step 1:** user docs: the two new controls, what "shortened" looks like to the model, the groups of three turns, that the utility model changes how searches are routed and is not covered by the replay evaluation, that search tools with their own utility model keep it.
- [ ] **Step 2:** spec: section "Stage 2b as built" (scope decision with the evidence above, deviations, evaluation results from Task 7); roadmap entries "Stored reasoning" and "Earlier summarizing (plan 2c, threshold unit open)".
- [ ] **Step 3: Commit** `docs(session-optimization): Stage 2b`.

## Self-review notes

- Spec 2.2 row 3 (old tool outputs, batches, across turns only): Tasks 2 to 4. Row 6 (utility model, fills in only, counted as calls, outside the token total): Task 5. Rows 4 and 5: out of scope, see "Scope". Spec 2.3 (UI groups "History" and "Auxiliary calls"): Task 6. Spec 2.4 (gate): Task 7.
- The spec's note "a repeated-hit reference is never rewritten later" holds: Task 2 leaves `same_as` references as they are, Task 3 only stops new references from pointing at shortened hits.
- The utility model cannot be evaluated with the replay (recorded tool results are replayed, routing does not run). It therefore ships without a default.
