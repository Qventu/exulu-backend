# Session Optimization, Stage 1: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the chat prompt prefix cacheable for every instance, slim the knowledge-search output the model sees, record per turn what was saved, and build the replay harness that gates these and all later measures.

**Architecture:** Volatile prompt content (clock, memory recall, file listing, answer language) moves out of the system prompt into a per-turn context block stored on the user message's metadata and replayed verbatim. Claude requests get cache breakpoints through a prepare-step. The search tool gets a `toModelOutput` that drops everything the model does not need. A small per-turn ledger counts removed tokens per request and lands in message metadata and the daily `tracking` counters. A sequential replay script regenerates final answers from recorded sessions under two request layouts and scores them.

**Tech Stack:** TypeScript, Vercel AI SDK `ai@6.0.330`, `@ai-sdk/openai-compatible` to a LiteLLM proxy, Jest, Postgres via knex, `tsx` for scripts.

**Spec:** `docs/superpowers/specs/2026-12-12-session-optimization-design.md` (Stage 1, plus 2.4 for the harness). Stages 2 and 3 get their own plans once this one's evaluation results exist.

## Global Constraints

- Work in a sibling worktree `../backend-session-optimization` on branch `feature/session-optimization-stage-1`, cut from `develop`. Other sessions use the primary checkout. `node_modules` is symlinked from the primary checkout.
- Stage 1 is core, not EE: no entitlement check anywhere in this plan.
- Stored messages stay complete. Nothing in this plan removes or rewrites a stored message part. Additions to message `metadata` are allowed.
- Every transformation of history is deterministic: the same stored history yields byte-identical model input.
- Cache markers are set for Claude models only, never for Gemini.
- The operator's LiteLLM config is never written.
- Chat stream path only (`generateStream`). `generateSync`, channels, email intake and `ee/workers.ts` are not changed.
- No frontend change in this stage.
- Replay fixtures and results are customer content: they live under a directory given by `REPLAY_FIXTURE_DIR`, which must be outside both git repos. The scripts refuse to run otherwise. Nothing from that directory is committed.
- Database access from scripts is read-only (`default_transaction_read_only=on`) and takes its connection from `REPLAY_PG_*` variables only, never from `.env`.
- Replay and judging run sequentially in one process. No worker pools, no `Promise.all` over model calls.
- Replay model spend is capped at 100 EUR in total across all runs, against the Newlift gateway.
- Evaluation tolerance: the candidate loses at most 3 percentage points more pairwise comparisons than it wins, on at least 150 fixtures per set.
- Typecheck gate: `npm run type-check` reports a known baseline of errors on `develop`. Record the baseline count and error identities in Task 0 and require the same set after every task. A lower count is a failure to investigate, not a success. Test files are not typechecked by anything; do not rely on the compiler to validate fixtures.
- Jest: run single files with `npx jest <path>`; never run the suite with more than 2 workers (`--maxWorkers=2`).
- Merge to `develop` only after Task 9 passes. Task 4 (cache markers) may be merged earlier on its own if Daniel asks.

## Review Focus

1. **Sessions that started before this change.** Their user messages have no stored turn context. Expected: they keep working, only the newest turn gets a block, and nothing throws. Test in Task 2.
2. **A turn with no volatile content at all** (no memory, no files, language instruction off). Expected: the block still carries the date and time, and is the only thing added. Test in Task 1.
3. **Search output that is not the expected JSON** (an error string, a truncated result, an older stored shape without `chunks`). Expected: the model receives it unchanged and the ledger records zero. Test in Task 5.
4. **Agents with hidden sources.** Their stored chunks already lack ids and names. Expected: slimming does not fail and does not reintroduce anything. Test in Task 5.
5. **A model whose provider cannot be determined** (operator alias such as `fast-model`). Expected: no cache marker is set; behaviour is exactly as today. Test in Task 4.

---

### Task 0: Worktree and baselines

**Files:** none in the repo.

- [ ] **Step 1:** Create the worktree and branch named in Global Constraints; symlink `node_modules`.
- [ ] **Step 2:** Run `npm run type-check 2>&1 | tee /tmp/so-typecheck-baseline.txt`. Record the error count and keep the file for comparison after each task.
- [ ] **Step 3:** Run `npx jest src/exulu --maxWorkers=2` and record which suites pass. Expected: the same suites pass at the end.

---

### Task 1: Turn context block

**Files:**
- Create: `src/exulu/turn-context.ts`
- Test: `src/exulu/turn-context.test.ts`

**Interfaces:**
- Produces:
  - `buildTurnContext(input: { now: Date; memoryContext?: string; fileListing?: string; answerLanguage?: string }): string`
  - `withTurnContext(messages: UIMessage[]): UIMessage[]`
  - `TURN_CONTEXT_OPEN = "<turn-context>"`, `TURN_CONTEXT_CLOSE = "</turn-context>"`
  - Metadata key on user messages: `turnContext: string`

- [ ] **Step 1: Write the failing tests**

```ts
const now = new Date("2026-12-12T09:41:27Z");

test("time is given to the minute, never the second", () => {
  const a = buildTurnContext({ now });
  const b = buildTurnContext({ now: new Date("2026-12-12T09:41:58Z") });
  expect(a).toBe(b);
  expect(a).not.toMatch(/:\d\d:\d\d/);
});

test("with nothing volatile, the block holds only date and time", () => {
  const block = buildTurnContext({ now });
  expect(block.startsWith(TURN_CONTEXT_OPEN)).toBe(true);
  expect(block.endsWith(TURN_CONTEXT_CLOSE)).toBe(true);
  expect(block).toContain("current date");
});

test("sections appear in a fixed order: time, memory, files, language", () => {
  const block = buildTurnContext({ now, memoryContext: "MEM", fileListing: "FILES", answerLanguage: "LANG" });
  expect(block.indexOf("MEM")).toBeLessThan(block.indexOf("FILES"));
  expect(block.indexOf("FILES")).toBeLessThan(block.indexOf("LANG"));
});

test("withTurnContext prepends the stored block as a text part and leaves the input untouched", () => {
  const msg = { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }], metadata: { turnContext: "<turn-context>X</turn-context>" } };
  const out = withTurnContext([msg as never]);
  expect(out[0].parts[0]).toEqual({ type: "text", text: "<turn-context>X</turn-context>" });
  expect(out[0].parts[1]).toEqual({ type: "text", text: "hi" });
  expect(msg.parts).toHaveLength(1);
});

test("messages without a stored block, and assistant messages, pass through by reference", () => {
  const user = { id: "u0", role: "user", parts: [{ type: "text", text: "old" }] };
  const asst = { id: "a0", role: "assistant", parts: [{ type: "text", text: "x" }], metadata: { turnContext: "nope" } };
  const out = withTurnContext([user as never, asst as never]);
  expect(out[0]).toBe(user);
  expect(out[1]).toBe(asst);
});
```

- [ ] **Step 2:** Run `npx jest src/exulu/turn-context.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement both functions in `src/exulu/turn-context.ts`.** The time sentence keeps the wording of today's `genericContext` (`generate-stream.ts:941`), with the time formatted as hours and minutes. The block's first line states that it describes the moment this message was sent and that only the block on the latest message is current.
- [ ] **Step 4:** Run the test file. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(chat): turn context block for volatile prompt content`.

---

### Task 2: Stable system prompt

**Files:**
- Create: `src/exulu/system-prompt.ts`
- Test: `src/exulu/system-prompt.test.ts`
- Modify: `src/exulu/generate-stream.ts:938-1168` (system assembly), `:1186` (message conversion)
- Modify: `src/exulu/turn-metadata.ts` (add `turnContext?: string` to `ChatMessageMetadata`)

**Interfaces:**
- Consumes: `buildTurnContext`, `withTurnContext` from Task 1.
- Produces: `buildSystemPrompt(parts: SystemPromptParts): string` where

```ts
type SystemPromptParts = {
  instructions?: string;
  personalPrompt?: string;
  skillsBlock?: string;
  sessionFilesIntro?: string;   // the static paragraph, without the listing
  createProjectPrompt?: string;
  approvalGuardrail: string;
  credentialGuardrail?: string;
  contextCitationBlock?: string;
  webCitationBlock?: string;
};
```

- [ ] **Step 1: Write the failing tests**

```ts
test("the same parts give a byte-identical prompt", () => {
  expect(buildSystemPrompt(parts)).toBe(buildSystemPrompt({ ...parts }));
});

test("the prompt contains no clock, memory, listing or language line", () => {
  const prompt = buildSystemPrompt(parts);
  expect(prompt).not.toContain("current time");
  expect(prompt).not.toContain("current date");
});

test("order: instructions, personal prompt, skills, files intro, create-project, guardrails, citations", () => {
  const p = buildSystemPrompt({ instructions: "A", personalPrompt: "B", skillsBlock: "C", sessionFilesIntro: "D", createProjectPrompt: "E", approvalGuardrail: "F", credentialGuardrail: "G", contextCitationBlock: "H", webCitationBlock: "I" });
  const idx = ["A","B","C","D","E","F","G","H","I"].map((s) => p.indexOf(s));
  expect(idx.every((i) => i >= 0)).toBe(true);
  expect([...idx].sort((x, y) => x - y)).toEqual(idx);
});

test("missing instructions fall back to the existing default sentence", () => {
  expect(buildSystemPrompt({ approvalGuardrail: "F" })).toContain("You are a helpful assistant.");
});
```

- [ ] **Step 2:** Run `npx jest src/exulu/system-prompt.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `buildSystemPrompt`** by moving the existing string pieces out of `generateStream` unchanged in wording. The session-file listing (the part produced by `session-file-listing.ts`) is not a system part any more; only its static introduction paragraph is.
- [ ] **Step 4: Rewire `generateStream`.** Build the system string with `buildSystemPrompt`. Build the block with `buildTurnContext({ now: new Date(), memoryContext, fileListing: listing, answerLanguage })` and set it as `metadata.turnContext` on the newest user message in `messages` (the object that is returned as `originalMessages` and persisted). Pass `withTurnContext(messages)` into `convertToModelMessages` in place of `messages`. The variable handed to `memoryRecallStep` stays the new system string until Task 3 changes that function.
- [ ] **Step 5: Add a persistence test** in `src/exulu/turn-context.test.ts`:

```ts
test("a session whose earlier user messages have no stored block still converts", async () => {
  const history = [oldUserMessageWithoutMetadata, oldAssistantMessage, newUserMessageWithBlock];
  const model = await convertToModelMessages(withTurnContext(history));
  expect(JSON.stringify(model[0])).not.toContain("<turn-context>");
  expect(JSON.stringify(model[model.length - 1])).toContain("<turn-context>");
});
```

- [ ] **Step 6: Verify the stored message carries the block.** Find the test that covers chat persistence (search `saveChat` in `src/__tests__` and `src/exulu/*.test.ts`); add an assertion that the saved user message's `metadata.turnContext` is a non-empty string. If no such test exists, add one around `saveChat` with a stubbed db that captures the inserted `content`.
- [ ] **Step 7:** Run `npx jest src/exulu --maxWorkers=2` and `npm run type-check`. Expected: suites as in Task 0; typecheck errors identical to the baseline.
- [ ] **Step 8:** Commit: `feat(chat): stable system prompt, volatile content moves to the turn context`.

---

### Task 3: Follow-up memory recall without changing the system prompt

Today `memoryRecallStep` returns a new `system` string mid-turn (`src/exulu/memory/recall-step.ts:46`). That changes the first bytes of the request and discards the cache for the rest of the turn.

**Files:**
- Modify: `src/exulu/memory/recall-step.ts`
- Modify: `src/exulu/generate-stream.ts` (call site in `composePrepareSteps`)
- Test: `src/exulu/memory/recall-step.test.ts` (extend the existing file if present)

**Interfaces:**
- Produces: `memoryRecallStep(recall: Pick<RecallResult, "followUp">): PrepareStepFn`. The second parameter is removed. When there are follow-up memories the function returns `{ messages }`: the step's incoming messages plus one trailing `user` message whose text is `buildFollowUpBlock(found)`. It never returns `system`.

- [ ] **Step 1: Write the failing tests**

```ts
test("found memories are appended as a trailing user message, system is untouched", async () => {
  const step = memoryRecallStep({ followUp: async () => [memory] });
  const out = await step({ stepNumber: 1, messages: [m1, m2], steps: [stepWithToolCall] });
  expect(out).not.toHaveProperty("system");
  expect(out!.messages).toHaveLength(3);
  expect(out!.messages![0]).toBe(m1);
  expect(out!.messages![2]).toMatchObject({ role: "user" });
});

test("on a later step the earlier messages are passed through by reference and the note is last", async () => {
  // call step twice with a growing messages array; the first N entries of the
  // second result are the same objects as the second input's first N entries
});

test("no follow-up memories: returns undefined", async () => { /* ... */ });
```

- [ ] **Step 2:** Run the test file. Expected: FAIL.
- [ ] **Step 3:** Implement. Check `composePrepareSteps` (`src/exulu/context-guard.ts` or where it is defined) for how two steps that both return `messages` are combined; `contextGuard` also returns `messages`. The recall step must receive the guard's output, not the original, so order it after `contextGuard` and make sure the composer threads `messages` from one step to the next. Add a composer test if that threading is not already covered.
- [ ] **Step 4:** Run `npx jest src/exulu/memory src/exulu/context-guard.test.ts --maxWorkers=2`. Expected: PASS.
- [ ] **Step 5:** Commit: `fix(memory): follow-up recall no longer rewrites the system prompt mid-turn`.

---

### Task 3b: Stable image URLs across turns

History image parts are re-signed while the request is built (`src/exulu/generate-stream.ts:95-115`, `resolveFreshFileUrl`). A signed URL that differs on every turn changes the history bytes and breaks the cache at the first image.

**Files:**
- Modify: the module that defines `resolveFreshFileUrl` (find with `grep -rn "export.*resolveFreshFileUrl" src`)
- Test: the test file next to it

**Interfaces:**
- Produces: `resolveFreshFileUrl` returns the stored URL unchanged while it remains valid for more than `MIN_REMAINING_VALIDITY_MS = 60 * 60 * 1000`, read from the URL's own `X-Amz-Date` and `X-Amz-Expires` parameters. It re-signs only below that, or when those parameters are missing or unparsable. `now` becomes an optional parameter for tests.

- [ ] **Step 1:** Read the function. If it already keeps a still-valid URL, record that in the commit message of Task 2 and skip this task.
- [ ] **Step 2: Write the failing tests**

```ts
test("a URL valid for another 5 hours is returned as is, sign is not called", async () => { /* sign = jest.fn(); expect(sign).not.toHaveBeenCalled() */ });
test("a URL with 30 minutes left is re-signed", async () => { /* expect(sign).toHaveBeenCalledTimes(1) */ });
test("a URL without X-Amz-Date is re-signed", async () => { /* … */ });
test("a URL the caller may not re-sign is still refused exactly as before", async () => { /* mayResign: () => false keeps today's result */ });
```

- [ ] **Step 3:** Run the test file. Expected: FAIL.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Run the test file and `npm run type-check`.
- [ ] **Step 6:** Commit: `fix(chat): keep still-valid signed image URLs so history stays byte-identical`.

---

### Task 4: Cache markers for Claude

**Files:**
- Create: `scripts/repro-cache-markers.ts` (spike, committed as a repro like `scripts/repro-view-page-image.ts`)
- Create: `src/exulu/cache-markers.ts`
- Test: `src/exulu/cache-markers.test.ts`
- Modify: `src/exulu/generate-stream.ts` (prepare-step list, and how `system` is passed if the spike requires it)

**Interfaces:**
- Produces:
  - `isClaudeModel(modelId: string | undefined, provider?: string): boolean`
  - `cacheMarkerStep(opts: { modelId?: string; provider?: string }): PrepareStepFn`

- [ ] **Step 1: Spike.** Write `scripts/repro-cache-markers.ts`: with `createOpenAICompatible` against a LiteLLM proxy (URL and key from `REPRO_LITELLM_BASE_URL` / `REPRO_LITELLM_KEY`, model from `REPRO_MODEL`), send the same request twice within a minute: a system text of at least 5,000 tokens, one user message. Try these shapes in order and print `usage` (including `cachedInputTokens` and the raw `prompt_tokens_details`) for both calls of each:
  1. `providerOptions: { openaiCompatible: { cache_control: { type: "ephemeral" } } }` on the last message, system passed as the `system` string.
  2. The same, plus the system prompt passed as a `system`-role message object carrying the same provider option.
  Pass criterion: on the second call `cachedInputTokens` is greater than zero and covers the system text. Run it against a Claude model on the Newlift gateway (counts toward the 100 EUR cap; two small calls). Record which shape passed in the commit message.
- [ ] **Step 2: Decide from the spike.**
  - A shape passed: continue with Step 3 using that shape.
  - Neither passed: do not implement the prepare-step. Instead add a startup warning in the LiteLLM supervisor path (`src/exulu/litellm/`) that fires when the operator config lists a Claude model without `cache_control_injection_points`, add the mevakipi snippet to the operator docs, commit, and skip to Task 5. Report this outcome to Daniel; it reopens decision 4 in the spec.
- [ ] **Step 3: Write the failing tests**

```ts
test.each([
  ["claude-sonnet-5", undefined, true],
  ["vertex_ai/claude-opus-5", undefined, true],
  ["fast-model", "anthropic", true],
  ["fast-model", "vertex_ai-anthropic_models", true],
  ["fast-model", undefined, false],
  ["vertex-gemini-3.8-flash", undefined, false],
  [undefined, undefined, false],
])("isClaudeModel(%s, %s) is %s", (id, provider, expected) => {
  expect(isClaudeModel(id, provider)).toBe(expected);
});

test("non-Claude model: the step returns undefined", async () => {
  expect(await cacheMarkerStep({ modelId: "vertex-gemini-3.8-flash" })({ stepNumber: 0, messages: [u1] })).toBeUndefined();
});

test("Claude: the last message carries the marker, earlier messages are the same objects", async () => {
  const out = await cacheMarkerStep({ modelId: "claude-sonnet-5" })({ stepNumber: 0, messages: [u1, a1, t1] });
  expect(out!.messages![0]).toBe(u1);
  expect(out!.messages![2]).not.toBe(t1);
  expect(out!.messages![2].providerOptions.openaiCompatible.cache_control).toEqual({ type: "ephemeral" });
  expect(t1.providerOptions).toBeUndefined();
});
```

- [ ] **Step 4:** Run the test file. Expected: FAIL.
- [ ] **Step 5: Implement.** The provider, where known, comes from the LiteLLM catalog (`src/exulu/litellm/catalog.ts`); pass it in from the call site. Put `cacheMarkerStep` last in `composePrepareSteps` so it marks the final shape of the step's messages. Apply the system-prompt marker in whichever way the spike showed to work.
- [ ] **Step 6:** Run `npx jest src/exulu/cache-markers.test.ts` and `npm run type-check`. Expected: PASS; baseline unchanged.
- [ ] **Step 7:** Commit: `feat(chat): prompt cache breakpoints for Claude models`.

---

### Task 5: Slim search output for the model

**Files:**
- Create: `ee/agentic-retrieval/model-output.ts`
- Test: `ee/agentic-retrieval/model-output.test.ts`
- Modify: `src/templates/tools/convert-exulu-tools-to-ai-sdk-tools.ts:632` (add `toModelOutput` for tool id `agentic_context_search`)

**Interfaces:**
- Produces:
  - `slimRetrievalOutput(result: string): { text: string; savedChars: number }`
  - `buildRetrievalModelOutput(onSaved?: (savedTokens: number) => void): (output: unknown) => { type: "text"; value: string } | { type: "json"; value: unknown }`
- Kept per chunk: `chunk_content`, `chunk_id`, `chunk_index`, `chunk_metadata`, `chunk_source`, `item_id`, `item_name`, `item_external_id`, `item_updated_at`, `item_fields`, `context`.
- Dropped per chunk: `chunk_created_at`, `chunk_updated_at`, `item_created_at`, `rerank_score`.
- Dropped at top level: `steps`, `reasoning`, `timings`, `usage`, `totalTokens`. The result becomes `{ chunks: [...] }`.

- [ ] **Step 1: Write the failing tests**

```ts
test("keeps content and citation fields, drops the envelope", () => {
  const { text, savedChars } = slimRetrievalOutput(JSON.stringify(fullOutput));
  const parsed = JSON.parse(text);
  expect(Object.keys(parsed)).toEqual(["chunks"]);
  expect(parsed.chunks[0]).toMatchObject({ chunk_content: "…", chunk_id: "c1", chunk_index: 0, item_id: "i1", item_name: "doc.pdf", context: { id: "ctx", name: "Docs" } });
  expect(parsed.chunks[0]).not.toHaveProperty("rerank_score");
  expect(parsed.chunks[0]).not.toHaveProperty("chunk_created_at");
  expect(savedChars).toBe(JSON.stringify(fullOutput).length - text.length);
});

test("chunk order is preserved", () => { /* ids in, same ids out */ });

test.each(["not json", "", JSON.stringify({ error: "x" }), JSON.stringify({ chunks: "nope" })])(
  "unexpected shape %p is returned unchanged with zero saved", (raw) => {
    expect(slimRetrievalOutput(raw)).toEqual({ text: raw, savedChars: 0 });
  });

test("hidden sources: chunks without ids or names are kept as they are", () => {
  const { text } = slimRetrievalOutput(JSON.stringify({ chunks: [{ chunk_content: "x", chunk_index: 0 }], steps: [] }));
  expect(JSON.parse(text).chunks[0]).toEqual({ chunk_content: "x", chunk_index: 0 });
});

test("the same input always gives the same text", () => { /* call twice, toBe */ });

test("buildRetrievalModelOutput reports saved tokens and passes non-result outputs through", () => {
  const seen: number[] = [];
  const fn = buildRetrievalModelOutput((n) => seen.push(n));
  const out = fn({ result: JSON.stringify(fullOutput) });
  expect(out.type).toBe("text");
  expect(seen[0]).toBeGreaterThan(0);
});
```

- [ ] **Step 2:** Run the test file. Expected: FAIL.
- [ ] **Step 3: Implement.** The tool's stored output is `{ result: string }` where `result` is the JSON produced by `serializeOutput` (`ee/agentic-retrieval/pipeline/index.ts:82`). Check the exact argument shape `toModelOutput` receives in `ai@6.0.330` (see how `buildAuthToolModelOutput` in `src/templates/tools/auth-tool-model-output.ts` reads it) and follow that. Saved tokens are `estimateTokens` of the dropped characters (`src/exulu/context-budget.ts:44`).
- [ ] **Step 4: Wire it** at `convert-exulu-tools-to-ai-sdk-tools.ts:632`: a tool with `id === "agentic_context_search"` gets `toModelOutput: buildRetrievalModelOutput(...)`. An auth-wrapped search tool keeps the auth output builder wrapped around it; do not drop either. The `onSaved` callback is connected in Task 6.
- [ ] **Step 5: Check the consumers of the full output are unaffected.** `grep -rn "p->'output'\|output?.result\|\.result)" src ee` for code that parses the stored tool result (claim check, citations, memory): they read the stored part, which is unchanged. Add no code; note the finding in the commit message.
- [ ] **Step 6:** Run `npx jest ee/agentic-retrieval/model-output.test.ts src/templates/tools --maxWorkers=2` and `npm run type-check`.
- [ ] **Step 7:** Commit: `feat(retrieval): send the model only chunks and citation fields`.

---

### Task 6: Savings ledger

**Files:**
- Create: `src/exulu/optimization-ledger.ts`
- Test: `src/exulu/optimization-ledger.test.ts`
- Modify: `src/exulu/turn-metadata.ts` (`ChatMessageMetadata.optimization`)
- Modify: `src/exulu/generate-stream.ts` (create the ledger, pass it to tool conversion and the prepare-step list, return it)
- Modify: `src/exulu/routes.ts:1074-1100` (write the snapshot on `finish`; update `tracking`)

**Interfaces:**
- Produces:

```ts
export type OptimizationMetadata = {
  enabled: boolean;                 // Stage 1: always false (no switch yet)
  saved: Record<string, number>;    // measure id -> estimated tokens saved this turn
  systemTokens: number;
  toolTokens: number;
  steps: number;
};

export function createTurnLedger(): TurnLedger;
export type TurnLedger = {
  setSizes(sizes: { systemTokens: number; toolTokens: number }): void;
  /** Content removed from the request from now on, re-counted on every later step. */
  addResident(measure: string, savedTokens: number): void;
  /** Called once per model request. Adds every resident amount to the totals. */
  onStep(): void;
  snapshot(enabled: boolean): OptimizationMetadata;
};
export function ledgerStep(ledger: TurnLedger): PrepareStepFn;   // calls onStep, returns undefined
```

- Measure id used in this stage: `slim_search_output`.

- [ ] **Step 1: Write the failing tests**

```ts
test("a resident saving counts once per step it is present in", () => {
  const l = createTurnLedger();
  l.addResident("slim_search_output", 100);   // from history
  l.onStep();                                  // step 1: 100
  l.addResident("slim_search_output", 40);     // new search result after step 1
  l.onStep();                                  // step 2: 140
  l.onStep();                                  // step 3: 140
  expect(l.snapshot(false).saved).toEqual({ slim_search_output: 380 });
  expect(l.snapshot(false).steps).toBe(3);
});

test("no measures: saved is an empty object, sizes are kept", () => {
  const l = createTurnLedger();
  l.setSizes({ systemTokens: 1200, toolTokens: 3400 });
  l.onStep();
  expect(l.snapshot(false)).toEqual({ enabled: false, saved: {}, systemTokens: 1200, toolTokens: 3400, steps: 1 });
});

test("zero and negative amounts are ignored", () => { /* addResident("x", 0) and -5 leave saved empty */ });
```

- [ ] **Step 2:** Run the test file. Expected: FAIL.
- [ ] **Step 3: Implement the ledger.**
- [ ] **Step 4: Wire it in `generateStream`.** Create one ledger per turn. `systemTokens` is `estimateTokens(system)`. `toolTokens` is `estimateTokens` of the JSON of every tool's name, description and input JSON schema. Pass `(n) => ledger.addResident("slim_search_output", n)` as the `onSaved` callback from Task 5. Put `ledgerStep(ledger)` first in `composePrepareSteps`. Return the ledger next to `recall` in the function's result.
- [ ] **Step 5: Write it out in `routes.ts`.** In `messageMetadata`, on `finish`, add `optimization: result.ledger.snapshot(false)`. After the stream finishes (where the turn's statistics are updated today; search `updateStatistic(` in `routes.ts`), call `updateStatistic` once per measure with a saved amount above zero: `name: "optimization_saved_tokens"`, `label: "<agent id>:<measure id>"`, `type` as used by the neighbouring token statistics, `count: <saved tokens>`, plus the same user, role and project arguments as the neighbouring call.
- [ ] **Step 6: Add a route-level assertion.** In the existing test that covers `finishTurnMetadata` / the metadata callback (search `finishTurnMetadata` in tests), assert that the finish fragment contains `optimization` with the five keys. If the callback is not unit-tested, extract the `finish` branch into a function in `turn-metadata.ts` that takes the ledger snapshot, and test that.
- [ ] **Step 7:** Run `npx jest src/exulu --maxWorkers=2` and `npm run type-check`.
- [ ] **Step 8:** Commit: `feat(chat): per-turn optimization ledger in message metadata and tracking`.

---

### Task 7: Replay harness: fixtures and request building

**Files:**
- Create: `scripts/replay-eval/guard.ts`, `scripts/replay-eval/extract-fixtures.ts`, `scripts/replay-eval/fixture.ts`, `scripts/replay-eval/arms.ts`
- Test: `scripts/replay-eval/guard.test.ts`, `scripts/replay-eval/fixture.test.ts`, `scripts/replay-eval/arms.test.ts`
- Modify: `jest.config.cjs` only if `scripts/` is not already matched by `testMatch`

**Interfaces:**
- Produces:

```ts
// guard.ts
export function resolveFixtureDir(env: NodeJS.ProcessEnv, repoRoots: string[]): string; // throws if unset or inside a repo
export function readOnlyPgConfig(env: NodeJS.ProcessEnv): PgConfig;                     // throws if any REPLAY_PG_* is missing

// fixture.ts
export type Fixture = {
  id: string;                 // "<instance>:<session>:<assistant message id>"
  set: "retrieval" | "multi-turn" | "late-turn";
  instance: string;
  agent: { id: string; name: string; instructions: string };
  model: string;
  askedAt: string;            // ISO time of the user message
  history: UIMessage[];       // everything before the cut turn's user message
  userMessage: UIMessage;
  turnToolParts: unknown[];   // tool parts of the cut assistant turn, as stored
  recordedAnswer: string;     // kept for reference only, never used as an arm
  recalledMemories?: unknown[];
  feedback?: 0 | 1;
};
export function cutFixture(rows: StoredMessageRow[], assistantMessageId: string, meta: FixtureMeta): Fixture | null;

// arms.ts
export type ArmRequest = { system: string; messages: ModelMessage[] };
export type Arm = { id: string; build(fixture: Fixture): Promise<ArmRequest> };
export const ARMS: Record<"today" | "stage1", Arm>;
```

- `today` reproduces the current layout: clock and memory in the system prompt after the instructions, search output unslimmed.
- `stage1` uses `buildSystemPrompt`, `buildTurnContext` / `withTurnContext` and `slimRetrievalOutput`.
- Both arms end with the tool history flattened to plain text and no tools declared, using the existing final-answer mechanism in `src/exulu/resolve-max-steps.ts` (`finalAnswerGuard` / `flattenToolHistory`). Gemini imitates tool calls from structured history even with no tools declared, so structured tool parts must not reach the model in a replay.
- Both arms use `askedAt` as the clock, so the time in the prompt is the recorded one.

- [ ] **Step 1: Write the failing tests**

```ts
// guard.test.ts
test("refuses when REPLAY_FIXTURE_DIR is unset", () => { expect(() => resolveFixtureDir({}, [repo])).toThrow(/REPLAY_FIXTURE_DIR/); });
test("refuses a directory inside a repo", () => { expect(() => resolveFixtureDir({ REPLAY_FIXTURE_DIR: repo + "/tmp/x" }, [repo])).toThrow(/outside/); });
test("accepts a directory outside every repo", () => { expect(resolveFixtureDir({ REPLAY_FIXTURE_DIR: "/tmp/replay" }, [repo])).toBe("/tmp/replay"); });
test("pg config requires every REPLAY_PG_* and sets read-only", () => {
  expect(() => readOnlyPgConfig({ REPLAY_PG_HOST: "127.0.0.1" })).toThrow();
  expect(readOnlyPgConfig(fullEnv).options).toContain("default_transaction_read_only=on");
});

// fixture.test.ts
test("cuts at the assistant message: history excludes the cut turn, tool parts are kept, answer text is separated", () => { /* … */ });
test("returns null when the assistant message has no text answer over 200 chars", () => { /* … */ });
test("content containing \\u0000 is cleaned, not thrown on", () => { /* … */ });
test("a compaction checkpoint in the history is respected (history starts at the newest checkpoint)", () => { /* uses sliceHistoryAtCheckpoint */ });

// arms.test.ts
test("today: the system prompt contains the recorded time; stage1: it does not, the last user message does", async () => { /* … */ });
test("stage1 request is smaller than today for a fixture with a search result", async () => { /* compare JSON length */ });
test("neither arm sends a structured tool part", async () => { /* no role 'tool', no tool-call content parts */ });
test("building the same fixture twice gives identical requests", async () => { /* toEqual on both arms */ });
```

- [ ] **Step 2:** Run `npx jest scripts/replay-eval --maxWorkers=2`. Expected: FAIL.
- [ ] **Step 3: Implement `guard.ts`, `fixture.ts`, `arms.ts`.**
- [ ] **Step 4: Implement `extract-fixtures.ts`** (CLI, `npx tsx scripts/replay-eval/extract-fixtures.ts --instance newlift --set retrieval --limit 200`). It reads `agent_messages`, `agent_sessions`, `agents` and `feedback` with the read-only config, joins sessions with `agent_sessions.id::text = agent_messages.session` and feedback with `feedback.session::text`, strips `\u0000` before parsing, and writes one JSON file per fixture under `<REPLAY_FIXTURE_DIR>/<instance>/<set>/`. Selection per set:
  - `retrieval`: assistant turns with at least one tool part whose type matches `/context_search/i` and a text answer over 200 characters; sessions with feedback first.
  - `multi-turn`: assistant turns at position 3 to 6 in their session that have tool parts in earlier turns.
  - `late-turn`: assistant turns at position 7 or later.
  Queries are bounded (`statement_timeout` 60 s, `LIMIT`), one at a time.
- [ ] **Step 5:** Run the tests. Expected: PASS. Run `npm run type-check`.
- [ ] **Step 6:** Commit: `feat(eval): replay fixtures and request arms`.

---

### Task 8: Replay harness: run, judge, report

**Files:**
- Create: `scripts/replay-eval/budget.ts`, `scripts/replay-eval/checks.ts`, `scripts/replay-eval/judge.ts`, `scripts/replay-eval/report.ts`, `scripts/replay-eval/run.ts`
- Test: one `.test.ts` next to each of the first four

**Interfaces:**
- Consumes: `Fixture`, `Arm`, `ARMS`, `resolveFixtureDir` from Task 7.
- Produces:

```ts
// budget.ts
export function createBudget(file: string, capEur: number): { spentEur(): number; canSpend(estimateEur: number): boolean; add(eur: number): void };

// checks.ts
export function citationCheck(baseline: string, candidate: ArmRequest): { ok: boolean; missing: string[] };
export function identifierCheck(baseline: string, candidateAnswer: string): { ok: boolean; missing: string[] };

// judge.ts
export type Verdict = "baseline" | "candidate" | "tie";
export function buildJudgePrompt(input: { question: string; a: string; b: string }): string;
export function assignSides(fixtureId: string): { a: "baseline" | "candidate"; b: "baseline" | "candidate" }; // deterministic from the id
export function parseVerdict(raw: string, sides: ReturnType<typeof assignSides>): Verdict | null;

// report.ts
export type SetResult = { set: string; n: number; baselineWins: number; candidateWins: number; ties: number; checkFailures: number };
export function passes(result: SetResult): { ok: boolean; reason: string };
```

- Pass rule in `passes`: `n >= 150`, and `(baselineWins - candidateWins) / n * 100 <= 3`, and `checkFailures === 0`.
- The budget file lives in `REPLAY_FIXTURE_DIR` and is shared by every run; the cap is `REPLAY_BUDGET_EUR`, default `100`.
- Cost per call is read from LiteLLM's `x-litellm-response-cost` response header (USD), converted with `REPLAY_USD_EUR`, default `0.92`. If the header is missing, the run stops with an error instead of guessing.

- [ ] **Step 1: Write the failing tests**

```ts
// budget.test.ts
test("spend persists across instances and the cap is enforced", () => {
  const a = createBudget(file, 100); a.add(60);
  const b = createBudget(file, 100);
  expect(b.spentEur()).toBe(60);
  expect(b.canSpend(41)).toBe(false);
  expect(b.canSpend(40)).toBe(true);
});

// checks.test.ts
test("a citation in the baseline whose chunk_id is absent from the candidate request fails", () => { /* … */ });
test("identifiers: part numbers, file names and numbers with units from the baseline must appear in the candidate", () => {
  expect(identifierCheck("Use FST-2XT, see Handbuch_A.pdf, 24 V", "Use FST-2XT (Handbuch_A.pdf) at 24 V").ok).toBe(true);
  expect(identifierCheck("Use FST-2XT", "Use the controller").missing).toEqual(["FST-2XT"]);
});
test("identifier comparison ignores separator differences between FST-2XT and FST2XT", () => { /* ok: true */ });

// judge.test.ts
test("sides are stable for an id and differ across ids", () => { /* same id twice equal; over 200 ids both orders occur */ });
test("the prompt never names which answer is the candidate", () => { expect(buildJudgePrompt(x)).not.toMatch(/baseline|candidate|optimi/i); });
test("parseVerdict maps A/B/TIE through the side assignment and returns null on anything else", () => { /* … */ });

// report.test.ts
test.each([
  [{ n: 150, baselineWins: 30, candidateWins: 26, ties: 94, checkFailures: 0 }, true],   // 2.7 points
  [{ n: 150, baselineWins: 30, candidateWins: 25, ties: 95, checkFailures: 0 }, false],  // 3.3 points
  [{ n: 149, baselineWins: 0, candidateWins: 0, ties: 149, checkFailures: 0 }, false],   // too few
  [{ n: 200, baselineWins: 10, candidateWins: 40, ties: 150, checkFailures: 1 }, false], // a check failed
])("passes(%j) is %s", (r, ok) => { expect(passes({ set: "s", ...r }).ok).toBe(ok); });
```

- [ ] **Step 2:** Run `npx jest scripts/replay-eval --maxWorkers=2`. Expected: FAIL for the new files.
- [ ] **Step 3: Implement the four modules.** The judge prompt asks which answer serves the user's question better given the same evidence, with the options A, B or TIE, and tells the judge to answer TIE when the differences are stylistic.
- [ ] **Step 4: Implement `run.ts`** (CLI: `--instance`, `--set`, `--baseline today`, `--candidate stage1`, `--limit`, `--judge-model`). For each fixture, strictly one after another: build both arm requests, generate both answers with the fixture's own model at temperature 0, run the two checks, ask the judge, append one line to `<REPLAY_FIXTURE_DIR>/results/<run id>.jsonl`. Before every model call, check the budget; stop cleanly when the next call could exceed it. A fixture already present in the run's results file is skipped, so a stopped run resumes. Gateway from `REPLAY_LITELLM_BASE_URL` and `REPLAY_LITELLM_KEY`; the script prints the host and the remaining budget and waits for `--yes` before the first call. At the end it prints the `SetResult` and the `passes` verdict, with no fixture content.
- [ ] **Step 5:** Run the tests and `npm run type-check`.
- [ ] **Step 6:** Commit: `feat(eval): sequential replay run with blind judge, checks and budget cap`.

---

### Task 9: Evaluation run and sign-off

This task needs Daniel: database tunnels, the Newlift gateway key, and his go-ahead before spending. It produces no code.

- [ ] **Step 1:** With the Newlift tunnel on `127.0.0.1:5433` and the ALGI tunnel on `127.0.0.1:5434` open, extract fixtures: Newlift `retrieval` 200, Newlift `late-turn` 200, ALGI `multi-turn` 200, ALGI `late-turn` 200. Report how many each set yielded.
- [ ] **Step 2:** Dry-run 5 fixtures of one set (`--limit 5`) and report the cost per fixture. Project the total for all four sets. If the projection exceeds the remaining budget, propose which sets to shrink to 150 and ask Daniel before continuing.
- [ ] **Step 3:** Run `today` against `stage1` on all four sets, one set after another.
- [ ] **Step 4:** Report per set: n, wins, ties, check failures, pass or fail, and spend. Aggregate figures only.
- [ ] **Step 5: Gate.** All sets pass: write the summary into a new section "Stage 1 evaluation" at the end of the spec, commit it, and offer the branch for merge. Any set fails: do not merge; list the failing checks and the ten fixtures the judge scored most clearly for the baseline (ids only), and bring the finding to Daniel.
- [ ] **Step 6: After deployment** on an instance, compare the share of cached input tokens per model for the seven days before and after, from the assistant message metadata (`cachedInputTokens / inputTokens`), and the `optimization.saved` totals. Report both.
