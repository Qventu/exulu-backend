# Session optimization and energy estimate

**Date:** 2026-12-12
**Status:** Open decisions answered by Daniel 2026-12-12; implementation plan follows
**Repos:** `exulu/backend` (develop), `exulu/frontend` (main)

## Intent

Customers increasingly treat resource-conscious AI use as a buying criterion.
End users cannot be expected to think about tokens. The platform should do it
for them: one switch, "Session optimization", that lowers token consumption
automatically, shows plainly what it does, and shows an estimate of the energy
this saves.

Daniel's decisions (2026-12-11/12):

- The switch may apply lossy measures, not only lossless ones. Quality loss is
  kept minimal by measuring every measure against recorded real sessions
  (Newlift, ALGI, ai.open) before it ships.
- A fixed catalogue of measures built into the platform (not an external
  compression proxy, not a self-tuning optimizer in this version).
- One switch turns everything on. A "Details" section lets an admin adjust
  individual measures with sliders and inputs.
- The switch is instance-wide, with a per-agent exception.

Everything else in this document is a proposal by Claude and is marked as such
in "Calls made by Claude" at the end.

## Evidence

Read-only analysis of production data, 2026-12-11.

| | ALGI | Newlift | ai.open (platform chat path only) |
|---|---|---|---|
| Period | 2026-06-30 to 2026-12-11 | to 2026-12-11 | 2026-07-31 to 2026-11-19 |
| Turns / sessions | 3,050 / 1,266 | 4,322 / 2,545 | n/a (LiteLLM daily tables) |
| Input tokens | 992 M | 986 M | 259 M Claude, 490 M Gemini |
| Output tokens | 7.1 M | 11.7 M | n/a |
| Input served from provider cache | 66 % | 13 % | Claude 1 %, Gemini 66 % |
| Claude cache share | (little Claude use) | 0.0 % on 337 M tokens | 1.0 % |
| Avg. size of one knowledge search result | ~70k chars | ~230-250k chars | n/a |
| Share of stored tool data that is search output | 82 % | ~100 % | n/a |

Further ALGI findings: fixed overhead per request (system prompt and tool
definitions) is about 7-9k tokens; 6 % of turns (13+ steps) cause 46 % of input
tokens; 28 % of retrieved chunks in the last 45 days had already been returned
earlier in the same session; 26 % of each chunk's JSON is envelope, not content.
Newlift differs: 79 % of input comes from turns with 2-3 steps, so the cost sits
in the search result itself, not in long loops.

Consequences:

- Consumption is almost entirely input (85:1 to 140:1). Output-side techniques
  are irrelevant here.
- The effect of each measure differs strongly per customer and per agent.
- Two structural defects affect every instance and cost nothing to fix in
  quality terms (Stage 1).

Code findings (verified):

- `src/exulu/generate-stream.ts:941-956` puts the current time, to the second,
  into the system prompt directly after the agent instructions. Memory recall,
  the session-file listing with relative ages, and the response-language line
  follow further down. The prompt prefix therefore changes on every turn, and
  provider caching only works between the steps of one turn.
- No `cache_control` marker is set anywhere in `src` or `ee`. Anthropic caches
  only on explicit markers, so Claude through the platform runs uncached.
  mevakipi added `cache_control_injection_points` to its own LiteLLM config on
  2026-12-10; the other instance configs have none.
- `agentic_context_search` is exempt from the tool-output cap
  (`OUTPUT_OFFLOAD_EXEMPT_TOOL_IDS`,
  `src/templates/tools/convert-exulu-tools-to-ai-sdk-tools.ts:87`) and its
  serialized output (`ee/agentic-retrieval/pipeline/index.ts:82`) carries
  `steps`, timings, usage and repeated chunk metadata besides the chunks.
- Old tool outputs are only collapsed when the context window is full
  (`src/exulu/context-guard.ts`); there is no automatic compaction, only a
  block at 95 % of the usable window (`src/exulu/compact-session.ts` is the
  manual route).
- `toModelOutput` is already applied to historical tool results
  (`generate-stream.ts:1182`), so what the model sees can differ from what is
  stored and shown.
- Instance-wide settings already have a pattern: `src/exulu/platform-setting.ts`
  with `embedder-settings.ts` and `transcripts-settings.ts` as consumers.

## Goals

1. Fix the two structural defects for every instance, with no switch.
2. Record, per turn, how many tokens each measure removed, so savings are
   counted and not estimated after the fact.
3. Provide the switch with a Details section; each measure shows what it does
   and what it saved.
4. Ship each lossy measure only after a replay evaluation on recorded sessions
   shows its default setting does not measurably hurt answers.
5. Show an energy estimate for the tokens saved, as a range with its method
   disclosed.

## Non-goals (this version)

- Automatic routing of easy turns to a smaller model. Highest quality risk, and
  a model switch discards the provider cache.
- A self-tuning optimizer that adjusts the sliders per instance. It is the
  intended follow-up and needs the ledger and replay harness built here.
- An external compression layer (Headroom, LLMLingua, TOON re-serialization).
- Output-side terseness prompts.
- CO2 figures, water figures, or anything presented as fit for audited
  sustainability reporting.
- Optimizing routine runs, channel runs and the non-streaming API path. Chat
  stream first; see "Left to the builder".

## Anti-goals

- An energy number presented as measured. It is an estimate and must always be
  labelled and shown as a range.
- A savings number that cannot be traced to recorded per-turn figures.
- A measure that silently drops an identifier, part number, file name or
  citation the answer depends on.
- A measure that lowers token counts while raising cost, by breaking provider
  caching more often than it saves.
- The model being told content is available when it has been removed with no
  way to get it back.

## Constraints

- **Stored messages stay complete.** Measures change what is sent to the model,
  never what is stored in `agent_messages`. The chat UI, citations, claim check
  and the session-files panel keep working on full data. The existing
  `toModelOutput` hook and the history-preparation step are the places to act.
- **Cache-aware.** Any edit to earlier history invalidates the provider cache
  from that point on. Measures that touch older messages must act in batches
  and monotonically (once collapsed, a message stays collapsed in the same
  form), so the prefix changes rarely, not every turn. Transformations must be
  deterministic: the same stored history always yields the same bytes.
- **Recoverable.** When a tool output is collapsed, the model keeps a pointer it
  can act on (session file via `read_session_file`, or the instruction to
  search again). This follows the existing offload design.
- **Gemini and markers.** Injecting cache markers on Gemini switches it from
  implicit to explicit caching, which bills storage. Markers are for Claude
  models only.
- **Operator-owned LiteLLM config.** The platform reads the operator's config
  and does not rewrite it. Cache markers therefore have to be set in the
  request by the backend, or documented as a config recommendation, or both.
- **Schema changes** go through `src/postgres/init-db.ts` / the auto-ALTER
  mechanism, not a manual script.
- **Agent config in the frontend** is re-serialized through a zod schema that
  drops undeclared keys. Any new agent field must be declared there, or saving
  an agent in the UI deletes it.
- **Customer content.** Replay fixtures are customer conversations. They live
  outside both repos in a git-ignored directory and are never committed.
  Production databases are read with `default_transaction_read_only=on`.
- **No parallel fan-out.** Replay and judging run sequentially in one process.

## Approaches considered

**A. Fixed catalogue of measures in the platform (chosen).** Four to six
measures implemented in the backend, each with its own setting, its own
per-turn savings record and its own replay evaluation. Trade-off: more to build
than dropping in a proxy, but each measure targets a defect the data shows,
savings are attributable per measure, and cache behaviour stays under our
control.

**B. External compression proxy (Headroom as a LiteLLM guardrail).** Quick and
generic. Rejected for now: it needs LiteLLM 1.92 or later, does not address the
unstable prefix, missing Claude markers or uncapped search output, its quality
figures are self-reported on small samples, and savings are harder to attribute.
It could later become one measure inside the catalogue for `bash` and JSON
outputs.

**C. Self-tuning optimizer.** A job that analyses each instance's sessions and
adjusts parameters itself, gated by replay evaluations on that customer's data.
Closest to "optimizes the system over time", but the largest piece, and it needs
the ledger and replay harness of A anyway. Planned as the follow-up project.

Daniel chose A, with C as the later follow-up.

## Design

Three stages, delivered in this order. Each stage is usable on its own.

### Stage 1: Lossless corrections and the savings ledger

Applies to every instance, with no switch.

**1.1 Stable prompt prefix.** Reorder the request so that everything stable
comes first and everything volatile comes last:

- Stable, in the system prompt: glossary, agent instructions, custom
  instructions, personal prompt, skills listing, guardrail blocks, citation
  blocks.
- Volatile, moved out of the system prompt: current date and time, memory
  recall block, session-file listing, response-language line. They are sent as
  a context block attached to the newest user message. The block is stored with
  that message exactly as sent, as a hidden part the chat UI does not render,
  and replayed verbatim on later turns. Without that, the user message of turn
  N would differ in turn N+1 and the cache would break in front of turn N's
  tool results, which is where the cost sits. Each turn therefore carries the
  context that was true when it was asked; only the newest block is current,
  and the block says so.
- The time is given to the minute, not the second.
- Image parts in history must resolve to a stable representation across turns;
  today their signed URLs are regenerated on every turn.

This changes prompt layout, not content. It still goes through the replay
evaluation once, as a guard against behaviour changes (for example date
handling or language choice). For that reason fixture extraction and the replay
harness (2.4) are built as part of Stage 1, before 1.1 and 1.3 ship. Order
inside Stage 1: ledger and instrumentation, cache markers (1.2, no behaviour
change, ships on the spike result), harness, then 1.1 and 1.3 after a replay
pass.

**1.2 Cache markers for Claude.** For Claude models only, mark the end of the
system prompt and the end of the history before the newest message as cache
breakpoints, so that a tool loop and a follow-up turn only pay full price for
what is new. First step is a spike that proves, with a real request through
LiteLLM, that the marker reaches the provider and `cachedInputTokens` rises;
the audit showed the OpenAI-compatible provider passes message-level provider
options through, but whether LiteLLM forwards them was not verified. If
in-request markers do not survive, fall back to documenting the
`cache_control_injection_points` config used by mevakipi, and add a startup
warning when Claude models are configured without it.

**1.3 Slim search output for the model.** Give `agentic_context_search` a
`toModelOutput` that sends the model only what it needs to answer and cite:
chunk content plus the identifiers and source fields used for citations. Drop
`steps`, timings, usage and repeated per-chunk metadata. The stored tool part is
unchanged.

**1.4 Savings ledger.** Every measure, lossless or lossy, reports per request
how many estimated tokens it removed. Recorded:

- On the assistant message metadata, next to the existing usage: an
  `optimization` object with saved tokens per measure for that turn, the size of
  the system prompt and of the tool definitions, and whether optimization was
  on.
- Aggregated per day in the existing `tracking` counters, per agent, so the
  switch and the Details rows can show totals without scanning messages.

Token estimates use the existing `estimateTokens`. A saved token is counted once
per request in which the content would otherwise have been sent, so a search
result collapsed for six later steps counts six times. That is the honest
counterpart of how input tokens are billed.

Known limit, stated in the method note: the ledger counts what was removed. It
does not capture second-order effects, such as the model searching again
because an old result was collapsed. The replay evaluation and a comparison of
real input tokens per turn before and after rollout are the checks on that.

### Stage 2: The switch, the measures and the replay evaluation

**2.1 Settings.**

- Instance: one platform setting `session_optimization` holding `enabled` and
  the value of each measure. Follows the `platform-setting.ts` pattern.
- Agent: one nullable JSON field `session_optimization` on `agents` with three
  states: inherit (null), excluded, or own values for individual measures.
- Resolution at request time: excluded means off for that agent. Own values
  mean on for that agent with those values, whether or not the instance switch
  is on; measures the agent does not set take the instance value. Inherit
  follows the instance switch. This allows piloting on one agent before turning
  the instance switch on, and running a sensitive agent more cautiously.
- "Optimization was on" in the ledger is the resolved state for that turn.

**2.2 Measures.** Each has an id, a description shown in the UI, one control,
a default taken from the evaluation, and a ledger entry.

| Measure | What it does | Control |
|---|---|---|
| Repeated search hits | A chunk already present, uncollapsed, earlier in the session is replaced by a short reference to that earlier occurrence | on/off |
| Search result size | Caps the tokens of one search result; lowest-ranked chunks beyond the cap are dropped and the model is told how many were omitted | slider, tokens |
| Old tool outputs | Tool outputs older than N turns are collapsed to a short preview plus recovery pointer; done in batches to protect the cache | number of turns |
| Earlier summarizing | Runs the existing compaction automatically when the history exceeds a share of the context window, instead of only blocking at 95 % | slider, percent of window |
| Stored reasoning | Reasoning parts from earlier turns are not sent again | on/off |
| Utility model | Auxiliary calls (search routing, suggestions, task label) use a cheaper configured model instead of the agent's model | model picker |

Notes:

- "Old tool outputs" acts across turns only. Collapsing inside a running tool
  loop stays with the existing context guard, because a loop cannot be replayed
  without the live sandbox and tools.
- "Stored reasoning" needs a check that Gemini does not require earlier thought
  signatures; if it does, the measure is limited to providers where it is safe.
- "Utility model" has no effect on the main answer path but can change
  retrieval routing; it is evaluated on the retrieval fixtures. It only fills
  in where neither the search tool nor the agent has a utility model set
  (`ee/agentic-retrieval/pipeline/config.ts:80`); an explicit setting there
  wins. It removes no tokens, so its row shows the number of calls moved to the
  cheaper model, not a token percentage, and it does not enter the token total.
- "Repeated search hits" identifies a chunk by a hash of its content, not by
  its id, so it also works for agents with hidden sources, where ids and names
  are stripped. The reference names the earlier occurrence by position ("same
  as hit 3 of an earlier search in this conversation").
- A repeated-hit reference is never rewritten later. If "Old tool outputs" has
  since collapsed the earlier result, the reference stays as it is; its wording
  tells the model to search again if the earlier hit is no longer visible. The
  late-turn fixtures cover this case.
- Per-agent daily totals go into `tracking` using its existing columns (agent
  in `label`); the table has no agent dimension of its own.

**2.3 The UI.** In the admin settings:

```
Session optimization                                  [ ON ]
Lowers token consumption automatically. Answers may differ
slightly in rare cases.

Last 30 days:  -38 % input tokens  ·  approx. 12-90 kWh saved (estimate)

v Details
  Search results
   [x] Do not resend hits already delivered              -9 %
   Size per search       [====|------]  20k tokens      -14 %
  History
   Collapse old tool outputs after  [ 3 ] turns          -8 %
   Summarize history from  [===|-------]  40 % of window -5 %
   [x] Do not resend stored reasoning                    -1 %
  Auxiliary calls
   Utility model for routing and suggestions [ ... v ]   -1 %
```

Figures are placeholders. Each row shows its own saved share from the ledger.
The fixed Stage 1 corrections are listed below the Details section as "always
on", with their savings, so the customer sees them too. In the agent
configuration: a three-way choice (use instance setting, exclude this agent, own
values) that opens the same controls.

**2.4 Replay evaluation.** The gate for every lossy measure and for the
defaults.

- Fixture: a recorded session cut at an assistant turn. It contains the stored
  history up to and including that turn's tool results.
- Two arms per fixture, both generated fresh so that model variance cancels:
  baseline (history as sent today, after Stage 1) and candidate (history after
  the measure under test). Tool results are replayed from the recording; no live
  tools run. Only the final answer is generated.
- Scoring: a blind pairwise judgement by a model (which answer is better, or
  equivalent, order randomized), plus deterministic checks: every source cited
  in the baseline answer is still citable in the candidate, and identifiers
  that appear in the baseline answer (part numbers, document names, file names)
  appear in the candidate.
- Fixture sets: Newlift retrieval turns (416 positive and 140 negative labelled
  turns exist from the feedback table), ALGI multi-turn sessions with long tool
  histories, and a set of late-turn fixtures (turn 7 and later) to exercise
  history measures. ALGI has no eval sets or test cases, only 76 feedback rows,
  so its fixtures come from recorded sessions.
- A measure's default is the most aggressive setting at which the candidate is
  not judged worse more often than the baseline beyond the agreed tolerance,
  and the deterministic checks pass. Proposed tolerance: the candidate loses at
  most 3 percentage points more pairwise comparisons than it wins, on at least
  150 fixtures per set.
- Runs sequentially, one process, resumable, with a fixed budget stated before
  each run.
- Lives as a script in the backend repo; fixtures and results live outside it.

### Stage 3: Energy estimate

- Input: the ledger's saved tokens per period, split into the classes the
  ledger can distinguish: input tokens that would have been read from cache and
  input tokens that would have been processed fresh. The split uses the cache
  share actually observed on the same turns.
- Coefficients: a small versioned table with a low and a high value in Wh per
  million tokens for each class and model family, each with its source. No
  provider publishes per-token energy; the table is built from published
  per-prompt figures and measured figures for open models, and the spread
  between low and high reflects that.
- Output: a range in kWh, always labelled as an estimate, with a "How is this
  calculated?" note naming the method, the sources, the table version and the
  limits (no validated figure exists for cached tokens; closed-model hardware is
  undisclosed).
- Shown in the switch header and on the usage dashboard.
- A changed coefficient table changes future figures only; past periods keep the
  version they were computed with.

## Left to the builder

- Exact shape of the volatile context block and how it is attached to the newest
  user message without being persisted.
- How image parts get a stable representation across turns.
- Batch rule for collapsing old tool outputs (how much uncollapsed old output
  accumulates before a batch runs).
- Wording of the collapse preview, the repeated-hit reference and the omitted-
  chunks notice.
- Slider ranges and steps.
- Whether routines, channels and the non-streaming path get Stage 1 in the same
  change or a follow-up. They share `generate-stream.ts` in part; the
  non-streaming path currently ignores `reasoning_effort`, which is a separate
  defect worth a note but not part of this work.
- Frontend placement inside the existing admin settings and agent configuration
  screens.

## Decisions by Daniel (2026-12-12)

1. The switch (Stage 2) and the energy estimate (Stage 3) are a licensed EE
   feature, gated through `ee/entitlements.ts`. The Stage 1 corrections and the
   ledger are core and apply to every instance.
2. Evaluation tolerance accepted: the candidate loses at most 3 percentage
   points more pairwise comparisons than it wins, on at least 150 fixtures per
   set.
3. Replay budget: 100 EUR in model cost in total, run against the Newlift
   gateway. The harness tracks spend and stops before exceeding it.
4. No separate config rollout of cache markers to Newlift and ai.open. The
   in-request markers of Stage 1.2 are the fix; a config change is only
   revisited if a gap remains after the module is in use.
5. Daniel approves the energy coefficient table before Stage 3 ships.

## Calls made by Claude

- Three stages in this order, with the lossless corrections outside the switch.
- The six measures, their controls and that defaults come from the evaluation.
- "Old tool outputs" acts across turns only.
- Savings counted per request in which content would have been sent.
- Ledger stored in message metadata and in `tracking`.
- Replay design: two fresh arms, replayed tool results, final answer only, blind
  pairwise judge plus deterministic checks.
- Energy as a kWh range with a versioned coefficient table; no CO2 in this
  version.
- Chat stream path first.
- After the builder check: the volatile block is stored hidden and replayed;
  the replay harness is built inside Stage 1; own values on an agent turn
  optimization on for that agent even when the instance switch is off; the
  utility-model measure only fills gaps and shows moved calls instead of
  tokens; repeated hits are matched by content hash and their references are
  never rewritten.

## Stage 1 evaluation (2026-12-13)

Replay of recorded turns through the request layout before Stage 1 ("today") and the Stage 1
layout, answers judged blind by `vertex-gemini-3.8-flash`. Harness: `scripts/replay-eval/`.

Method, as changed during the evaluation with Daniel's approval:

- Every answer pair is judged in both orders. A verdict counts only when both orders agree;
  otherwise the pair is a tie. The first single-order run showed a position lean (side B 60,
  side A 45).
- Pass rule: a set fails when the baseline's lead minus 1.645 standard errors is above
  3 points (one-sided 95 %). The fixed "at most 3 points" rule could not be met reliably even
  by identical arms at n = 160. Unchanged: at least 150 fixtures, no citation failure, no
  unresolved error, no fixture left unrun, identifier-loss difference at most 3 points.
- A control run (today against today) measures how often the judge separates two answers to
  the same request.

Results:

| Set | n | today wins | Stage 1 wins | ties | citation failures |
|---|---|---|---|---|---|
| ALGI multi-turn | 160 | 47 | 33 | 80 | 0 |
| ALGI multi-turn, control (today vs today) | 160 | 19 | 18 | 123 | 0 |
| Newlift retrieval | 129 | 32 | 34 | 63 | 0 |

- ALGI passes the rule (lead 8.8 points, standard error 5.5). The set can only flag a lead of
  about 12 points or more.
- Newlift is balanced, also on `claude-sonnet-5` (10 / 13 / 20). Requests were 10.9 % smaller
  in input tokens. The set is short of the 150 fixtures agreed: the budget ran out, 6
  fixtures errored (gateway timeouts, a Vertex 429, the gateway's own budget), 15 were not run.
- A read-only diagnosis of all 160 ALGI request pairs and 63 answer pairs found no lost
  information and no harness defect. The system prompt without clock and memory is
  byte-identical in both layouts, and the memory block reappears unchanged in the turn
  context. Answers are paraphrases; the judge follows length (Stage 1 answer more than 10 %
  shorter: today 26, Stage 1 6; more than 10 % longer: Stage 1 20, today 10).
- The control understates noise for models that answer deterministically at temperature 0:
  identical requests give identical answers, which tie trivially.
- The evaluation found one real defect: search results stored May to July 2026 keep their
  chunks in `steps[].chunks`, and the slimming emptied them. Fixed in d031b251.

Not measured:

- Late-turn sets on both instances (too few sessions for one cut per session; the extractor
  now supports several cuts per session, the run was not funded).
- A weak signal on ALGI: in turns without knowledge search and without memory (31 fixtures),
  the Stage 1 answer is more often the shorter one (19 against 4). Not confirmed, not refuted.
  The test would be two layout variants: the turn-context block on the current message only,
  and the block after the question text instead of before it.
- A control with a meaning-free change (clock format only), which would give the noise floor
  for deterministic models.

Spend: EUR 99.87 booked of the EUR 100 cap; about EUR 90 are recorded call costs, the rest are
reservations kept for calls that errored.

Sign-off: Daniel released Stage 1 on 2026-12-13 with these results and these gaps.

## Stage 2a as built (2026-12-13)

Plan: `docs/superpowers/plans/2026-12-13-session-optimization-stage-2a.md`. Built: the
entitlement `session-optimization`, the instance setting and the per-agent field, the admin
page, the agent editor section, the savings query, and two of the six measures of 2.2. The
history measures and the utility model are plan 2b.

Deviations from the Stage 2 text above, each decided during the build:

- **Repeated search hits: references by tag, not by position.** Every hit the model sees
  carries `hit_ref` ("h" plus 8 hex characters of the content hash); a repeat is replaced by
  `same_as: <hit_ref>` plus its own citing fields. Position wording ("hit 3 of an earlier
  search") could name a different hit than the model counts, because searches without hits
  are not counted. Cost: about 22 characters per hit while the measure is on; the recorded
  saving is net of that and never negative.
- **Repeated search hits run after the context guard.** A result the guard collapsed is not
  a target, so a reference never points at content the model cannot see. When the guard
  collapses the owning result in a later step, the repeat is sent in full again.
- **Search result size: by relevance score, and off by default.** The result list is not in
  one rank order (main, fallback and memory blocks are appended), so the cap drops by
  `rerank_score`. An offline check on recorded turns (no model calls) showed that dropping
  whole hits by rank removes passages the recorded answer cited:

  | Budget per search | Newlift retrieval (298 citing turns) | ALGI multi-turn (26 citing turns) |
  |---|---|---|
  | 60,000 tokens | 14 % of turns lose a cited hit | 0 % |
  | 40,000 | 27 % | 0 % |
  | 30,000 | 42 % | 0 % |
  | 20,000 | 59 % | 8 % |
  | 10,000 | 72 % | 31 % |

  A quarter of cited hits rank in the bottom half of their result. Newlift results hold a
  median of 11 hits and 67,000 tokens, about 6,000 tokens per hit. The measure therefore has
  its own switch (`search_result_cap_enabled`, default off) and a warning in the UI. Request
  size against Stage 1 on the same recordings: repeated hits alone 8 to 10 % smaller; with a
  20,000-token budget 71 % smaller at Newlift and 34 % at ALGI, at the loss shown above.
- **Savings share.** The denominator is its own counter (`optimization_input_tokens`, per
  agent id), written by the chat route together with the saved counters, so both cover the
  same turns. Figures start when the feature is rolled out.
- **Who may set an agent's choice.** Anyone who may edit the agent. Own values turn
  optimization on for that agent while the instance switch is off, as 2.1 intends.
- **Settings query** is readable by any signed-in user (the agent editor needs the instance
  values); changing the setting needs super admin and the licence.

Not done: the replay evaluation of the two measures (no budget; arms `cap20k`, `dedupe`,
`stage2a` exist in `scripts/replay-eval/`). Rollout order: backend, schema update, then
frontend.

## Stage 2a evaluation: repeated search hits (2026-12-13/14)

Baseline `stage1`, candidate `dedupe` (Stage 1 plus the repeated-hits measure). Judge
`vertex-gemini-3.8-flash`, every pair in both orders, a verdict counts only when both agree.
The size-per-search measure was not evaluated; it ships off (see "Stage 2a as built").

| Set | n | stage1 wins | dedupe wins | ties | citation failures | identifier loss (dedupe / stage1 / both) | input tokens |
|---|---|---|---|---|---|---|---|
| ALGI multi-turn | 160 | 28 | 33 | 99 | 0 | 64 / 59 / 35 | -10.2 % overall, -16.3 % in the 76 fixtures whose request shrinks |
| Newlift retrieval, only the fixtures in which the measure replaces a hit | 63 of 63 | 11 | 12 | 40 | 0 | 46 / 44 / 35 | -23.7 % |

Reading:

- No quality loss in either set: wins are balanced, no citation failure, no error.
- Identifier rule: the fixed 3-point limit flagged both sets (3.1 and 3.2 points). An offline
  check on the ALGI answers and rebuilt requests showed noise: no missing identifier was
  removed from the request; identifiers that sit in replaced hits are missing 16 times with
  the measure and 20 times without it. Daniel approved (2026-12-14) the same noise term as
  for the lead rule: fail only when difference - 1.645 * standard error exceeds 3 points
  (`identifierLossStats`). Standard errors: ALGI 4.5, Newlift 7.1 points; both sets pass it.
- ALGI passes the full rule. The Newlift set is below 150 fixtures by design: only 63 of the
  320 retrieval fixtures contain a repeated hit, and the others send the same request with
  and without the measure. Its input saving is that of affected turns, not the instance
  average (offline estimate: about -8 % of request size across all retrieval fixtures).
- Cost: EUR 56.73 (ALGI 13.52, Newlift 43.21); budget book at EUR 156.60. The Newlift run
  needed two gateway keys because the first one hit its gateway budget after 32 fixtures.

Result: the repeated-hits measure stays on by default.

## Stage 2b as built (2026-12-14)

Plan: `docs/superpowers/plans/2026-12-14-session-optimization-stage-2b.md`. Built: "Old tool
outputs" and "Utility model". Not built: "Stored reasoning" and "Earlier summarizing".

**Scope, from an offline look at the recorded fixtures (no model calls):**

- Stored reasoning is 0.0 % of history in all four fixture sets (1 of 597 fixtures has any).
  The measure would save nothing today. Roadmap.
- Histories are 40k to 220k tokens at the median and 150k to 290k at the 90th percentile,
  against 1M context windows for the Gemini models in use. "Earlier summarizing" at a share
  of the window would rarely fire. Daniel (2026-12-14): the control stays as specified
  (percent of window); the measure is not built now (plan 2c, parked).

**Old tool outputs (`old_tool_outputs`).**

- Pure transform `collapseOldToolOutputs` on the converted model messages, once per turn,
  before `streamText`. It is not a prepare step: other prepare steps inject `role: "user"`
  messages per step, which would change the turn count inside a turn.
- A turn starts at every user message. With T turns and "keep N":
  `boundary = floor((T - N) / 3) * 3`; tool results of turns 1..boundary are shortened. The
  steps of three keep the prompt prefix stable for the provider cache. With N = 3 nothing is
  shortened before turn 6.
- A search result keeps its top-level keys; each hit becomes `collapsed: true`, its citation
  fields and a 200-character preview. Other outputs keep 400 characters plus a note. Outputs
  of 1,200 characters or less, media outputs and the current turn are untouched; an error
  output stays an error output.
- Repeated-hit references never point at a shortened hit: the dedupe step passes shortened
  hits through, and the next full copy becomes the tagged original.
- Deviations from the plan: default **off** until the evaluation passes (final review; the
  plan had a provisional "on"); "once shortened stays shortened" does not hold across a
  compaction, where turns are renumbered and the prefix changes anyway.

**Utility model.**

- `utility_model` in the measure values ("" = the agent's own model). Used by the search
  pipeline's micro-calls (only when the search tool sets no utility model of its own), the
  task label and the follow-up suggestions.
- `resolveModel` never rejects an unknown or forbidden id, so the fallback sits at call time:
  `withUtilityFallback` runs a failing call on the agent's model, sends every later call of
  that wrapper there, and rebuilds the provider options for the fallback model in the search
  pipeline. Warnings carry the model id, error name and status code, never the provider's
  message (it can repeat the user's email).
- Counted as calls moved: tracking name `optimization_utility_calls`, label = agent id, only
  successful requests. Not part of saved tokens or the saved share. The task-label count can
  arrive after the turn's statistics are written and is then missed.
- Not covered by the replay evaluation (recorded tool results are replayed, routing does not
  run). Ships without a default.

**Offline check of old tool outputs against the `dedupe` arm (request characters; "cited"
= recorded answers that cite a chunk whose only full copy sits in a shortened turn):**

| Set | n | keep 3: size | keep 3: cited | keep 1: size | keep 1: cited |
|---|---|---|---|---|---|
| ALGI late-turn | 57 | -45.1 % | 0 of 2 | -62.4 % | 1 of 2 |
| ALGI multi-turn | 200 | -0.6 % | 1 of 50 | -13.6 % | 16 of 50 |
| Newlift late-turn | 20 | -39.2 % | 2 of 13 | -72.0 % | 4 of 13 |

"Keep 1" cuts into hits that answers cite in about a third of citing turns; it is not worth a
paid evaluation. "Keep 3" is the candidate. The paid evaluation (`dedupe` against
`collapse3`) is open: it needs more late-turn fixtures (read-only extraction with
`--per-session 3`) and a budget.

## Stage 2b evaluation: old tool outputs (2026-12-14)

Baseline `dedupe`, candidate `collapse3` (the same plus old tool outputs, keep 3). Judge
`vertex-gemini-3.8-flash`, both orders. Late-turn fixtures only, and only those whose request
the measure changes. More fixtures were extracted first (read-only, `--per-session 3`): ALGI
129 from 58 sessions, Newlift 34 from 20 sessions. That is all there is: Newlift has 25
sessions with seven or more turns.

| Set | n | dedupe wins | collapse3 wins | ties | citation failures | identifier loss (collapse3 / dedupe / both) | input tokens |
|---|---|---|---|---|---|---|---|
| ALGI late-turn | 106 | 25 | 22 | 59 | 0 | 41 / 42 / 25 | -51.0 % |
| Newlift late-turn | 34 | 8 | 10 | 16 | 0 | 21 / 21 / 17 | -43.5 % |

Reading:

- No quality loss shows in either set: wins are balanced, no citation failure, no error,
  identifier loss equal on both sides. Newlift by model: Claude 4 / 3 / 7, Gemini 4 / 7 / 9.
- Neither set reaches the 150 fixtures the rule asks for, and it cannot: the fixtures are
  every affected late turn that exists, with up to three cuts per session, so they are also
  correlated. The lead a set of this size could flag is 13.6 points (ALGI) and 23.5 points
  (Newlift). A moderate loss would not be seen at Newlift.
- Input tokens fall by about half in the affected turns. The measure does nothing before
  turn 6.
- "Keep 1" was not run (see the offline check under "Stage 2b as built").
- Cost: EUR 40.02 (ALGI 11.80, Newlift 28.22); budget book at EUR 196.62.

Decision (Daniel, 2026-12-14): the measure is on by default with "keep 3", although the
150-fixture gate cannot be met. "Stage 2b as built" above still describes the default as off;
this decision replaces that.

## Stage 3 as built (2026-12-15)

Plan: `docs/superpowers/plans/2026-12-14-session-optimization-stage-3.md`.

**Coefficient table, version 1, approved by Daniel on 2026-12-14.** Wh per million saved
input tokens. The high values include a data-centre share (the source study's PUE of 1.14); the low values for small and unknown are GPU-only measurements:

| Class | Examples | fresh low | fresh high | cached low | cached high |
|---|---|---|---|---|---|
| `large` | Claude Sonnet and Opus, Gemini Pro, GPT | 10 | 150 | 0 | 15 |
| `small` | Gemini Flash and Flash-Lite, Claude Haiku, "mini" / "nano" / "lite" models | 2 | 40 | 0 | 4 |
| `unknown` | everything else | 2 | 150 | 0 | 15 |

Where the bounds come from:

- Low: prefill measurements on open 7B to 8B models with vLLM on an A100 give 0.0069 to
  0.0090 J per input token, GPU only (arXiv 2610.19819, Table 1), which is 1.9 to 2.5 Wh per
  million. The large class is scaled up from that for model size; newer hardware pulls the
  other way. 10 is a judgement, not a measurement.
- High: "How Hungry is AI?" (arXiv 2505.09598 v6, Table 4) models Claude 3.7 Sonnet at 0.950 /
  2.989 / 5.671 Wh for 100/300, 1k/1k and 10k/1.5k input/output tokens. Solving the three
  figures for a per-input-token term, a per-output-token term and a fixed per-request term gives
  about 147 Wh per million input tokens, about 2,700 Wh per million output tokens and about
  0.12 Wh per request. The study states neither; its
  model is latency-based and includes a PUE of 1.14.
- Data-centre share: Google reports 0.24 Wh for the median Gemini text prompt against 0.14 Wh
  for the active accelerators, a factor of about 1.7, at a fleet PUE of 1.09 (arXiv 2508.15734). This factor is context for
  the width of the range; it is not applied to any value in the table.
- Cached tokens: no measured value exists in any source read. 0 to 10 % of the fresh high
  value is assumed.
- The small class has no direct source for closed models: low is the measured open-model
  figure, high is a judgement between that and the large class.

**How it works.**

- Model class from the model id (`modelClass`): small when the id, with "gemini" removed
  ("gemini" contains "mini"), contains haiku, flash, mini, nano or lite; otherwise large when
  it contains opus, sonnet, gemini, gpt or claude; otherwise unknown. Known misclassification:
  ids containing "minimax" count as small, which errs low.
- At the end of a chat turn (`recordLedgerStatistics`), when licensed: the turn's saved
  tokens are split by `cachedInputTokens / inputTokens` of the same turn (clamped to 0..1; no
  cache figure means everything counts as fresh, which raises both bounds), multiplied by the
  class's four values, and written as two integer counters in mWh: `optimization_energy_mwh_low`
  and `optimization_energy_mwh_high`, label `<agentId>:v<table version>`. Nothing is written
  when the high value rounds to 0.
- Values are fixed at write time, so a new table version changes future figures only.
  `energyTableVersion` is the current version, not the versions of the rows in the period.
- `readSavings` sums both counters over the period (all versions) and returns `energyLowWh`,
  `energyHighWh`, `energyTableVersion`; 0 when unlicensed. A failure in the energy part leaves
  the token figures intact.
- Frontend: one line under the token figure ("approx. 0.7–10 kWh electricity saved
  (estimate)") and a collapsible note. Values below 0.05 Wh show as "< 0.1 Wh". No CO2, no
  equivalents.

**Deviations from the Stage 3 text above.** Shown on the Session optimization page only, not
on the usage dashboard. A licensed instance with the switch off still gets a small figure,
from the always-on Stage 1 savings the page already shows in tokens.

**Scale.** 67 million saved input tokens (20 % of 337 million) are about 0.1 to 3 kWh on a
small model and 0.7 to 10 kWh on a large one. The token and cost saving is the stronger
argument; Daniel decided to show the figure anyway (2026-12-14).

## Roadmap

- **Memory blocks in the history.** With memory on, every earlier user message keeps the
  memory block of its own turn (about 27,000 characters after three turns at ALGI), so some
  requests grow instead of shrinking. The blocks keep the prompt prefix byte-stable; dropping
  them from earlier messages changes the last user message of the previous turn and breaks
  the cache from there on, including that turn's tool results. To design: keep only the
  current block, cap the block, or move memory to the end of the request. Decided by Daniel
  on 2026-12-13 as a roadmap item, not part of Stage 1.
- **Turn-context placement.** Test the two layout variants named under "Not measured" when
  eval budget is available.
- **Late-turn evaluation.** Run the late-turn sets with several cuts per session.
- **Search results: trim inside hits.** Dropping whole hits by rank loses cited passages
  (see "Stage 2a as built"). A measure that keeps every hit but sends an excerpt around the
  matching passage, with the full hit recoverable, would act where the tokens are (Newlift:
  about 6,000 tokens per hit).
- **Stored reasoning.** Not sent again on later turns. Not built: no stored reasoning in the
  recorded sessions (2026-12-14).
- **Earlier summarizing (plan 2c).** Automatic compaction at a share of the window. Parked;
  at 1M windows a share rarely fires.
- **Utility model follow-ups.** A short negative cache for a model that keeps failing (today
  every request tries it once); the agent in the spend tags of search micro-calls; the
  reasoning-off option for task-label and suggestion calls on Gemini models.
