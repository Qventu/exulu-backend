# Session Optimization Stage 2a Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The licensed switch "Session optimization" with its Details section, instance-wide with a per-agent exception, driving the first two measures (search result size, repeated search hits) and showing what each measure saved.

**Architecture:** A pure resolution function turns the instance setting (one `platform_configurations` row), the agent's nullable JSON field and the licence into one resolved object per chat turn. `generateStream` receives it and applies the measures: the size cap inside the retrieval tool's `toModelOutput`, the repeated-hit replacement as a `prepareStep`. Both report to the Stage 1 ledger. A GraphQL query sums the ledger counters per measure; the frontend shows the switch, the controls and the figures on a new admin page and in the agent editor.

**Tech Stack:** Backend: TypeScript, Vercel AI SDK `ai@6`, knex/Postgres, GraphQL, Jest. Frontend: Next.js, Apollo Client 3, react-hook-form, next-intl, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-12-session-optimization-design.md` (sections "Stage 2", "Constraints", "Stage 1 evaluation", "Roadmap").

**Scope split (my call):** Stage 2 is delivered as two plans. 2a (this plan) builds the switch, the settings, the UI and the two search measures. 2b adds the history measures (old tool outputs, earlier summarizing, stored reasoning) and the utility model; they plug into the catalogue built here. Stage 3 (energy) follows 2b; the UI of this plan shows tokens only.

**Repos and branches:** backend `../backend-session-optimization-2a` on `feature/session-optimization-stage-2a` from `develop`; frontend `../frontend-session-optimization-2a` on `feature/session-optimization-stage-2a` from `main`. Sibling worktrees with symlinked `node_modules` (the frontend build needs a real install; the build is run by Daniel or in CI).

## Global Constraints

- The switch and its measures are an EE feature: entitlement key `session-optimization` in `ee/entitlements.ts`. Unlicensed: every measure off, the mutation refuses, the UI shows a licence note. Stage 1 corrections stay on for everyone.
- Stored messages stay complete. Measures change what is sent to the model, never `agent_messages`.
- Deterministic and monotone: the same stored history and the same settings always yield the same bytes; a hit once replaced stays replaced in the same form.
- The instance switch is OFF by default. Nothing changes for an instance until an admin turns it on.
- Measure ids (ledger, settings, UI, replay arms use exactly these): `search_result_cap`, `dedupe_search_hits`. Stage 1's `slim_search_output` is "always on".
- Setting keys: platform configuration key `session_optimization`; agent column `session_optimization` (nullable json).
- Provisional defaults until the replay evaluation (Task 12) confirms or changes them: `dedupe_search_hits: true`, `search_result_cap_tokens: 20000`. Slider range 5,000 to 60,000 tokens, step 1,000.
- Recoverable: when hits are omitted or replaced, the text the model sees says so and says what to do (search again).
- Chat stream path only. Routines, channels and `generateSync` do not get the measures in this plan.
- Typecheck: exactly the same 8 baseline errors (compare identities). Known failing suites on develop: compact-session, resolve-context-window, skill-env/inventory, skills/skill-access. Jest with `--maxWorkers=2`.
- Schema changes only through `core-schema.ts` + the auto-ALTER in `src/postgres/init-exulu-db.ts`.
- Frontend: no violet or purple accents (`--primary` is purple: use `text-success` / Badge `success` for savings, never `primary` or the default Badge). All strings in `messages/en.json` and `messages/de.json`; `node scripts/check-messages.js` must pass. `ai` stays pinned at 6.0.332.
- No model calls and no database connections in tests. Replay runs (Task 12) need a budget approved by Daniel first: the EUR 100 of Stage 1 is spent.
- No customer content in the repos, in commits or in output.
- Commit on the feature branches only; no push, no merge.

## Review Focus

1. An agent row whose `session_optimization` is malformed (a string, an array, unknown mode, out-of-range cap): the turn must run with the instance setting, never throw. Test in Task 2.
2. A search result whose chunks carry no `rerank_score` (memory-override hits, legacy `steps[].chunks` shape): the cap must not drop them blindly or crash. Test in Task 5.
3. The same chunk returned twice inside ONE search result, and a hidden-sources agent (no ids): the replacement must still work on content hashes and never point a hit at itself. Test in Task 6.
4. Changing the slider mid-session: history bytes change once and stay stable afterwards (no flip-flop between steps of one turn). Test in Task 6 (byte stability across two steps and two turns).
5. An unlicensed instance with a stored `enabled: true` (licence lapsed): measures off, ledger `enabled: false`, UI read-only. Tests in Tasks 2, 3 and 9.

---

### Task 1: Entitlement and measure catalogue

**Files:**
- Modify: `ee/entitlements.ts` (type, all-false object, licensed object)
- Create: `ee/session-optimization/licence.ts`, `ee/session-optimization/measures.ts`
- Test: `ee/session-optimization/measures.test.ts`

**Interfaces (Produces):**

```ts
// licence.ts
export const sessionOptimizationLicensed = (): boolean; // checkLicense()["session-optimization"] === true

// measures.ts
export type MeasureId = "search_result_cap" | "dedupe_search_hits";
export const ALWAYS_ON_MEASURES = ["slim_search_output"] as const;
export type MeasureValues = { dedupe_search_hits: boolean; search_result_cap_tokens: number };
export const DEFAULT_MEASURES: MeasureValues; // { dedupe_search_hits: true, search_result_cap_tokens: 20000 }
export const CAP_RANGE = { min: 5000, max: 60000, step: 1000 } as const;
/** Tolerant: unknown keys dropped, wrong types dropped, cap clamped to CAP_RANGE and rounded to step. */
export function parseMeasureValues(raw: unknown): Partial<MeasureValues>;
```

- [ ] Write `measures.test.ts`: `parseMeasureValues` on `{dedupe_search_hits:false, search_result_cap_tokens: 1234567, junk: 1}` → `{dedupe_search_hits:false, search_result_cap_tokens:60000}`; on `"x"`, `null`, `[]` → `{}`; cap `7499` → `7000`; cap `"20000"` (string) dropped.
- [ ] Run it, expect failure; implement; run, expect pass.
- [ ] Add the entitlement key in all three places of `ee/entitlements.ts`; extend the existing entitlements test if one exists.
- [ ] Commit.

### Task 2: Settings resolution (pure)

**Files:**
- Create: `ee/session-optimization/resolve.ts`
- Test: `ee/session-optimization/resolve.test.ts`

**Interfaces:**

```ts
export type InstanceSetting = { enabled: boolean; measures: Partial<MeasureValues> };
export type AgentSetting = null | { mode: "excluded" } | { mode: "own"; measures: Partial<MeasureValues> };
export type ResolvedOptimization = { enabled: boolean; measures: MeasureValues; source: "off" | "instance" | "agent" };
export const OPTIMIZATION_OFF: ResolvedOptimization;
/** Tolerant parsers: pg may return parsed JSON or text; anything unusable is the neutral value. */
export function parseInstanceSetting(raw: unknown): InstanceSetting; // neutral: { enabled:false, measures:{} }
export function parseAgentSetting(raw: unknown): AgentSetting;       // neutral: null
export function resolveOptimization(input: { licensed: boolean; instance: InstanceSetting; agent: AgentSetting }): ResolvedOptimization;
```

Rules (from the spec, 2.1): unlicensed → off. Agent excluded → off. Agent own → on with agent values over instance values over defaults, whether or not the instance switch is on. Agent null → follows the instance switch with instance values over defaults.

- [ ] Write the test as a table over those rules, plus: malformed agent values (`"{"`, `{mode:"weird"}`, `{mode:"own"}` without measures, an array) resolve as inherit; `enabled: "true"` (string) is false; unlicensed with instance on and agent own → `OPTIMIZATION_OFF`.
- [ ] Run, fail, implement, pass. Commit.

### Task 3: Instance setting storage and GraphQL

**Files:**
- Create: `ee/session-optimization/settings.ts`, `src/graphql/mutations/session-optimization-input.ts`
- Modify: `src/graphql/schemas/index.ts` (SDL + query resolver), `src/graphql/mutations/index.ts`
- Test: `ee/session-optimization/settings.test.ts`, `src/graphql/mutations/set-session-optimization-settings.test.ts`

Copy the structure of `src/exulu/transcripts-settings.ts` and its mutation and tests (same db mock).

**Interfaces:**

```ts
// settings.ts — one row, config_key "session_optimization"
export async function getInstanceSetting(): Promise<InstanceSetting>;            // never throws
export async function saveInstanceSetting(patch: { enabled?: boolean; measures?: Partial<MeasureValues> }): Promise<InstanceSetting>; // merges over stored
```

```graphql
type SessionOptimizationMeasures { dedupe_search_hits: Boolean!, search_result_cap_tokens: Int! }
type SessionOptimizationSettings { licensed: Boolean!, enabled: Boolean!, measures: SessionOptimizationMeasures!, capRange: JSON! }
input SessionOptimizationMeasuresInput { dedupe_search_hits: Boolean, search_result_cap_tokens: Int }
input SessionOptimizationSettingsInput { enabled: Boolean, measures: SessionOptimizationMeasuresInput }
# Query:    sessionOptimizationSettings: SessionOptimizationSettings!
# Mutation: setSessionOptimizationSettings(input: SessionOptimizationSettingsInput!): SessionOptimizationSettings!
```

`measures` in the response are the stored values over `DEFAULT_MEASURES`. Query: any signed-in user with `super_admin`. Mutation: `super_admin` AND licensed, otherwise it throws (same wording style as the transcripts mutation; unlicensed message names the licence).

- [ ] Tests: get on empty table → neutral; save merges (saving `{enabled:true}` keeps stored measures); bad stored JSON → neutral; mutation refuses non-admin; mutation refuses unlicensed; mutation clamps an out-of-range cap; query returns `licensed:false` with stored values when unlicensed.
- [ ] Run, fail, implement, pass. Typecheck (the SDL is a template literal: a stray backtick drops the error count, compare identities). Commit.

### Task 4: Agent field and request wiring

**Files:**
- Modify: `src/postgres/core-schema.ts` (`agentsSchema`: `{ name: "session_optimization", type: "json" }`), `types/models/agent.ts`, `src/exulu/generate-stream.ts` (new named parameter `optimization?: ResolvedOptimization`, default `OPTIMIZATION_OFF`), `src/exulu/routes.ts` (chat stream route only)
- Test: `src/exulu/session-optimization-wiring.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 3.
- Produces: `generateStream({ ..., optimization })`; inside, `optimization` is in scope for Tasks 5 and 6. `routes.ts` resolves once per turn before calling `generateStream`: `resolveOptimization({ licensed: sessionOptimizationLicensed(), instance: await getInstanceSetting(), agent: parseAgentSetting(agent.session_optimization) })`, and writes `snapshotSafely(result.ledger, resolved.enabled)` into the turn metadata (today `enabled` is never passed and is always false).

- [ ] Test (style of `turn-context-byte-stability.test.ts`, real `generateStream`, `MockLanguageModelV3`): with no `optimization` argument the request is byte-identical to the current behaviour (snapshot of `doStreamCalls[0].prompt` before and after is equal for a fixture history with one search result).
- [ ] Test (style of `chat-route-wiring.test.ts`, source assertions): the chat route passes `optimization` and passes the resolved `enabled` to `snapshotSafely`; the routine caller in `ee/workers.ts` does not pass `optimization`.
- [ ] Implement. Typecheck. Commit.

### Task 5: Measure "search result size"

**Files:**
- Modify: `ee/agentic-retrieval/model-output.ts`, `src/templates/tools/convert-exulu-tools-to-ai-sdk-tools.ts` (pass the cap and a second hook), `src/exulu/generate-stream.ts` (wire cap and ledger)
- Test: `ee/agentic-retrieval/model-output.test.ts` (extend), `src/templates/tools/…` existing `buildToolModelOutput` test (extend)

**Interfaces:**

```ts
// model-output.ts
export type CapResult = { chunks: SlimChunk[]; omitted: number; savedChars: number };
/** Drops chunks until the JSON of the kept chunks is within capTokens (estimateTokens). */
export function capChunks(chunks: ChunkWithRank[], capTokens: number): CapResult;
export function slimRetrievalOutput(result: string, opts?: { capTokens?: number }): { text: string; savedChars: number; cappedChars: number };
export const buildRetrievalModelOutput: (hooks?: { onSaved?: (tokens: number) => void; onCapped?: (tokens: number) => void; capTokens?: number }) => (arg: unknown) => ModelOutput;
```

Rules:
- Rank comes from the stored result's `rerank_score`, read before slimming (the slimmed chunk still does not carry it). Drop lowest score first. Chunks without a score (memory-override hits, legacy shape) are dropped last. Ties and unscored chunks: drop from the end of the list. Kept chunks keep their original order.
- Never drop below 3 chunks; a single chunk larger than the cap is kept whole.
- When `omitted > 0`, the output JSON gains `"omitted_hits": <n>` and `"omitted_note": "<n> lower-ranked hits were left out to save tokens. Search again with a narrower query if the answer is not in the hits above."`.
- No cap argument, or nothing omitted: output byte-identical to today's.
- `savedChars` (slimming) and `cappedChars` (cap) are reported separately; the ledger gets `slim_search_output` and `search_result_cap`.
- `buildToolModelOutput` and `convertExuluToolsToAiSdkTools` hooks become `{ onRetrievalSaved?, onRetrievalCapped?, retrievalCapTokens? }`; `generateStream` passes `retrievalCapTokens` only when `optimization.enabled`.

- [ ] Tests: 10 scored chunks, cap fits 4 → the 4 best in original order, `omitted_hits: 6`, note present; unscored chunks survive scored ones; legacy shape (`steps[].chunks`, no scores) drops from the end; minimum 3 kept; one oversized chunk kept; no cap → output equals the Stage 1 output for the same input (existing fixtures); the same input and cap twice → identical text; auth scrub still runs before slimming (existing composition test stays green).
- [ ] Run, fail, implement, pass. Commit.

### Task 6: Measure "repeated search hits"

**Files:**
- Create: `ee/session-optimization/dedupe-search-hits.ts`
- Modify: `src/exulu/generate-stream.ts` (compose the step)
- Test: `ee/session-optimization/dedupe-search-hits.test.ts`, extend `src/exulu/session-optimization-wiring.test.ts`

**Interfaces:**

```ts
export type DedupeResult = { messages: ModelMessage[]; savedChars: number; replaced: number };
/** Pure. Walks tool-result parts in order; a search hit whose content hash was seen in an EARLIER tool result is replaced by a reference. */
export function dedupeSearchHits(messages: ModelMessage[]): DedupeResult;
export function dedupeSearchHitsStep(ledger: TurnLedger): PrepareStepFn;
```

Rules:
- A tool result is a search result when its text output parses as a JSON object with a `chunks` array whose entries have a string `chunk_content` (tool names differ per agent; do not match on names).
- Hash: sha256 of `chunk_content` after trimming. First occurrence in the whole request is kept. A repeat inside the same result that was already kept earlier in that result is left alone (in-result duplicates are the retrieval pipeline's business).
- Replacement entry: `{ "same_as": "hit <k> of search <s> in this conversation", "note": "Identical to that earlier hit. If it is no longer visible, search again." }` where `s` counts search results from 1 in request order and `k` is the 1-based position in that result. The entry keeps the fields used for citing that the repeat itself had (`chunk_id`, `item_id`, `item_name`, `chunk_index`, `context`) when present, and drops `chunk_content` and `chunk_metadata`.
- A reference is never re-pointed: it always names the first occurrence in the request as sent.
- Results that do not parse, and results after `finalAnswerGuard` flattened the history, are passed through untouched.
- Step order in `composePrepareSteps`: `dedupeSearchHitsStep` first, then `ledgerStep`, then the existing chain; `cacheMarkerStep` stays last. The step registers `ledger.addResident("dedupe_search_hits", tokens, "dedupe")` (one resident amount per request, replaced on each step) so every step in which the content would have been sent counts once.
- Composed only when `optimization.enabled && optimization.measures.dedupe_search_hits`.

- [ ] Tests (pure): two searches sharing 2 of 5 hits → the second result has 2 references naming the right positions, first result untouched; hidden-sources chunks (no ids) dedupe by content; in-result duplicate left alone; unparseable output untouched; three searches, hit in 1 and 3 → reference names search 1; running the function on its own output changes nothing (idempotent); `savedChars` equals the byte difference.
- [ ] Tests (wiring, real `generateStream`): measure off → request identical to Task 4's baseline; on → second search result in `doStreamCalls` carries references; two steps of one turn and the next turn send identical bytes for the already-sent history; the ledger snapshot has `dedupe_search_hits` counted once per step.
- [ ] Run, fail, implement, pass. Commit.

### Task 7: Savings query

**Files:**
- Create: `ee/session-optimization/savings.ts`
- Modify: `src/graphql/schemas/index.ts`
- Test: `ee/session-optimization/savings.test.ts`

```graphql
type SessionOptimizationSaving { measure: String!, tokens: Float!, alwaysOn: Boolean! }
type SessionOptimizationSavings { days: Int!, inputTokens: Float!, savedTokens: Float!, savedShare: Float!, measures: [SessionOptimizationSaving!]! }
# Query: sessionOptimizationSavings(days: Int = 30, agentId: ID): SessionOptimizationSavings!
```

```ts
export async function readSavings(input: { days: number; agentId?: string }): Promise<{ days; inputTokens; savedTokens; savedShare; measures }>;
```

- Saved: `tracking` rows with `name = "optimization_saved_tokens"`, `createdAt` within the last `days` days, label `<agentId>:<measure>` (split at the LAST colon); summed per measure; restricted to `agentId` when given. Every known measure id appears, with 0 when nothing was saved.
- Input tokens: `tracking` rows `name = "inputTokens"`, type AGENT_RUN, same period. Their label is the agent NAME (`routes.ts:1196-1210`), so for `agentId` the agent's current name is looked up.
- `savedShare = savedTokens / (savedTokens + inputTokens)`, 0 when the denominator is 0. `days` clamped to 1..365. `super_admin` only. Works unlicensed (the always-on figures are core).
- [ ] Tests with the db mock: sums per measure across agents and days; `agentId` filter; label with a colon inside the agent id part; empty table → zeros and share 0; unknown measure ids in the table are returned as they are.
- [ ] Run, fail, implement, pass. Commit.

### Task 8: Frontend data layer

**Files (frontend repo):**
- Create: `app/(application)/session-optimization/queries.ts`, `hooks.ts`, `types.ts`
- Modify: `lib/demo/resolvers.ts` (demo answers for the two queries and the mutation)
- Test: `app/(application)/session-optimization/hooks.test.ts`

**Interfaces:**

```ts
export type MeasureValues = { dedupe_search_hits: boolean; search_result_cap_tokens: number };
export type OptimizationSettings = { licensed: boolean; enabled: boolean; measures: MeasureValues; capRange: { min: number; max: number; step: number } };
export type OptimizationSavings = { days: number; inputTokens: number; savedTokens: number; savedShare: number; measures: { measure: string; tokens: number; alwaysOn: boolean }[] };
export function useOptimizationSettings(): { data?: OptimizationSettings; loading: boolean; save(patch: { enabled?: boolean; measures?: Partial<MeasureValues> }): Promise<void> }; // mutate, then refetch
export function useOptimizationSavings(input: { days?: number; agentId?: string }): { data?: OptimizationSavings; loading: boolean };
/** Share of one measure for display: tokens / (savedTokens + inputTokens), as a whole-number percent; null when there is no traffic. */
export function measureShare(savings: OptimizationSavings, measure: string): number | null;
```

- [ ] Tests: `measureShare` (normal, zero traffic → null, rounding); `save` calls the mutation with only the changed keys and refetches (Apollo `MockedProvider`, pattern of `memory-card.test.tsx`).
- [ ] Implement. `npx tsc --noEmit`, `npm test`. Commit.

### Task 9: Shared controls and the admin page

**Files:**
- Create: `components/session-optimization/measure-controls.tsx`, `app/(application)/session-optimization/page.tsx`, `layout.tsx`, `components/optimization-page.tsx`
- Modify: `components/shell/nav-config.ts` (admin group entry `session-optimization`, super_admin), `messages/en.json`, `messages/de.json`
- Test: `components/session-optimization/measure-controls.test.tsx`, `app/(application)/session-optimization/components/optimization-page.test.tsx`

**Interfaces:**

```ts
// measure-controls.tsx — used by the admin page and the agent editor
export function MeasureControls(props: {
  values: MeasureValues;
  capRange: { min: number; max: number; step: number };
  onChange(patch: Partial<MeasureValues>): void;
  disabled?: boolean;
  /** Whole-number percent per measure id, or null: shown at the row end as "-9 %" in text-success. */
  shares?: Record<string, number | null>;
}): JSX.Element;
```

Page layout (primitives `page-shell`, `page-header`, `setting-row`, `form-section`, `@/components/ui/switch|checkbox|slider|collapsible`), following the Transcripts settings page:

```
Session optimization                                   [ ON ]
Lowers token consumption automatically. Answers may differ
slightly in rare cases.

Last 30 days:  -12 % input tokens

v Details
  Search results
   [x] Do not resend hits already delivered                -4 %
   Size per search       [====|------]  20k tokens         -6 %
  Always on
   Slimmer search results                                  -2 %
   Stable prompt for provider caching                      (no token figure)
```

- Each control saves on change (debounced slider), then refetches; a failed save shows a toast and restores the value.
- Switch off: the Details controls stay visible and editable (they apply to agents with own values and when the switch is turned on); a one-line hint says so.
- Unlicensed: header, description, the always-on rows with their figures, and a licence note (`needsLicence` pattern of `external-release-field.tsx`); switch and controls disabled.
- No traffic: figures show "no data yet", not "0 %".
- Copy (EN; DE in `de.json`, informal-neutral, no jargon): title "Session optimization" / "Session-Optimierung"; description "Lowers token consumption automatically. Answers may differ slightly in rare cases." / "Senkt den Token-Verbrauch automatisch. Antworten können in seltenen Fällen leicht abweichen."; measure labels "Do not resend hits already delivered" / "Bereits gelieferte Treffer nicht erneut senden", "Size per search" / "Größe pro Suche". Remaining strings are the implementer's, in the same register.
- [ ] Tests (jsdom, `NextIntlClientProvider` with `en.json`, `ConfigContext` with and without the entitlement): toggling the checkbox calls `onChange({dedupe_search_hits:false})`; the slider reports values on the step grid; shares render as "-9 %" and null as "no data yet"; unlicensed renders the note and disabled controls; switch calls `save({enabled:true})`.
- [ ] Implement. `npm run lint`, `npx tsc --noEmit`, `npm test`, `node scripts/check-messages.js`. Commit.

### Task 10: Agent editor section

**Files:**
- Create: `app/(application)/agents/edit/[id]/sections/session-optimization.tsx`
- Modify: `edit/[id]/queries.ts` (`AGENT_EDITOR_FIELDS`, `UPDATE_AGENT_EDITOR`: variable `$session_optimization: JSON`, input field, return selection), `edit/[id]/hooks.ts` (default, snapshot, dirty check, save payload as `JSON.stringify`, discard, return value: follow `memory_config`), `edit/[id]/components/editor-view.tsx` (`ALL_SECTION_IDS`, render after `chat-experience`), `types/models/agent.ts`, `lib/demo/resolvers.ts`, `messages/*.json`
- Test: `sections/session-optimization.test.tsx`, extend `edit/[id]/demo-editor.test.ts`

**Interfaces:**

```ts
export type AgentOptimizationSetting = null | { mode: "excluded" } | { mode: "own"; measures: Partial<MeasureValues> };
export function parseAgentOptimization(raw: unknown): AgentOptimizationSetting; // same tolerance as the backend parser
```

- A `RadioGroup` with three choices: "Use the instance setting" / "Exclude this agent" / "Own values". "Own values" opens `MeasureControls`, pre-filled with the instance values; only values the admin changes are stored in `measures`.
- Under the choice, one line states the effect now, from the instance setting: for example "The instance switch is off: this agent is not optimized" or "On for this agent with its own values, even while the instance switch is off".
- The section is hidden when the instance is not licensed (pattern of `sections/channels.tsx`, including the nav anchor filter).
- The field is NOT added to the chat or list field lists (`AGENT_FIELDS`, `AGENT_LIST_FIELDS`): the chat does not need it, so the parity test is unaffected.
- [ ] Tests: each radio choice produces the right staged value; switching back to "instance" stages `null`; a malformed stored value renders as "instance"; save payload contains the stringified value (hook test or `demo-editor.test.ts`); hidden without the entitlement.
- [ ] Implement. Lint, tsc, tests, check-messages. Commit.

### Task 11: Operator notes and docs

**Files:**
- Modify: `mintlify-docs/` (one page under the admin tab: what the switch does, each measure in one paragraph, what "always on" means, how the figures are counted, the per-agent choice, the licence), backend `CHANGELOG`/release notes location used by the repo
- [ ] Write the page in the docs' existing structure and register it in the docs navigation. State plainly: the figures count tokens removed from requests; they are not a bill.
- [ ] Commit.

### Task 12: Replay evaluation of the two measures (needs Daniel's budget approval before any call)

**Files:**
- Modify: `scripts/replay-eval/arms.ts` (arms `cap20k`, `dedupe`, `stage2a` = both), tests
- Also in this task (harness fix from the roadmap): a call that fails with HTTP 429 releases its reservation; the pre-call reservation is the running average of the last 10 call costs times 1.5 instead of the largest call; a timeout is retried once after 30 s.

**Interfaces:** arms are built on `ARMS.stage1` by applying the production functions of Tasks 5 and 6 (`slimRetrievalOutput(..., {capTokens})`, `dedupeSearchHits`), never a re-implementation.

- [ ] Tests for the arms (request of `dedupe` equals `stage1` for a fixture with one search; differs for two overlapping searches) and for the three harness changes.
- [ ] Dry run (no `--yes`) on each fixture set; report fixture counts and the cost estimate.
- [ ] STOP. Ask Daniel for the budget and the gateway (the Newlift key's user budget is exhausted). Planned runs, baseline `stage1`, both judge orders: Newlift retrieval with `stage2a` (the set where cap and dedupe act most), ALGI multi-turn with `stage2a`; a measure that fails is rerun alone to find which one. The citation check is the hard gate for the cap: a cited chunk that the cap removed is a failure.
- [ ] After the runs: set the defaults from the results, add a "Stage 2a evaluation" section to the spec, and report.

## Self-review notes

- Spec 2.1 (settings, three agent states, resolution, ledger "on"): Tasks 2, 3, 4. Spec 2.2 rows 1 and 2: Tasks 5, 6; rows 3 to 6: plan 2b. Spec 2.3 (UI, per-row figures, always-on list, agent choice): Tasks 8 to 10; the energy part of the header line: Stage 3. Spec 2.4: harness exists from Stage 1; Task 12 adds the arms.
- Deviation from the spec text, to confirm: the cap drops by `rerank_score` instead of "lowest-ranked beyond the cap" by list position, because the result list is not in one global rank order (main, fallback and memory blocks are appended).
- The measures ship before their evaluation only in the sense that the code exists; the instance switch is off by default and Task 12 gates the defaults.
