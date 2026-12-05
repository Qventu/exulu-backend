# Item Fields in Search Results Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A context field declared with `search: { include: true }` has its current value returned with every search result chunk of its item, without being part of the embedded text.

**Architecture:** A small pure module decides which fields of a context are included, builds the extra select columns and maps a result row to `item_fields`. `vectorSearch` adds those columns to the select lists it already has on the joined items table and attaches `item_fields` to each chunk; neighbour-expansion rows copy it from the hit they expand. The agentic retrieval tool passes `item_fields` through to the model and cuts over-long strings.

**Tech Stack:** TypeScript, knex, jest (`npm test -- <path>`), `tsc --noEmit` via `npm run type-check`.

**Spec:** `docs/superpowers/specs/2026-12-04-item-fields-in-search-results-design.md` (decisions D1–D9). The frontend part (D8) is a separate change in the frontend repository and is not in this plan.

## Global Constraints

- Branch `feature/search-include-fields` from `develop`. Conventional commits in English, as in `git log`.
- **No customer, instance or project names** anywhere: code, tests, fixtures, docs, commits. Fixtures use generic names (`price`, `in_stock`, `products`).
- Property shape exactly: `search?: { include?: boolean }` on `ExuluContextFieldDefinition`. No other spelling, no alias.
- Allowed field types for the flag: `shortText`, `text`, `number`, `decimal`, `boolean`, `date`, `enum`. A context that sets `search.include` on a `hidden` field or on a field of any other type (`file`, `json`, `code`, `markdown`, `longText`, `uuid`) throws at construction, naming the field.
- Result key `item_fields: Record<string, unknown>` on `VectorSearchChunkResult`, keyed by the field's declared name; absent when the context includes no field.
- Values: as the driver delivers them, except a `date` becomes an ISO string. `null`, `undefined` and `""` are left out. **`false` and `0` are kept.**
- In the agentic retrieval tool output only: a string value longer than 500 characters is cut to 500 plus `…`.
- Access control, filters, ranking, the reranker's input, chunking and embedding are unchanged. A context without included fields produces the same SQL as today.
- The column name is never taken from caller input; it comes from the context's own field definitions through the same name-to-column mapping the items table uses (`sanitizeName`).
- No database is available in this environment: tests must not need Postgres. Put logic in pure functions and test those; test `vectorSearch` wiring with the query-builder mocking style already used in `src/graphql/resolvers/*.test.ts` if it fits, otherwise say what stayed untested.

## Review Focus

1. A field named like an existing result key or SQL keyword (`name`, `order`, `id`) must not collide with the fixed `item_*` columns or break the query. (Task 1 alias scheme, Task 2.)
2. `false` and `0` survive; `null` and `""` do not. (Task 1.)
3. The hybrid search path has its own select lists; an included field must come back there too, not only in the plain vector path. (Task 2.)
4. A hit's expanded neighbours carry the same `item_fields` as the hit. (Task 2.)
5. With sources hidden from external users, `item_fields` is still returned while item id and name are stripped. (Task 3.)

---

### Task 1: Field flag, validation, pure helpers

**Files:**
- Modify: `src/exulu/context.ts` (type `ExuluContextFieldDefinition`, constructor validation)
- Create: `src/exulu/search-fields.ts`
- Test: `src/exulu/search-fields.test.ts`
- Modify: wherever the field definition type is re-declared for consumers (check `types/` and `src/index.ts` exports) so `search` is part of the public type

**Interfaces:**
- Produces:

```ts
// search-fields.ts
export const SEARCH_INCLUDE_TYPES: ReadonlySet<string>;                       // the seven allowed types
export const ITEM_FIELD_ALIAS_PREFIX = "item_field__";
export type IncludedField = { name: string; column: string; type: string; alias: string };
export function assertSearchIncludeAllowed(fields: ExuluContextFieldDefinition[], contextId: string): void;  // throws
export function includedSearchFields(fields: ExuluContextFieldDefinition[]): IncludedField[];
export function itemFieldSelects(included: IncludedField[], itemsAlias?: string): string[];  // `items."<column>" as "item_field__<n>"`
export function mapItemFields(row: Record<string, unknown>, included: IncludedField[]): Record<string, unknown> | undefined;
export function truncateItemFields(itemFields: Record<string, unknown> | undefined, max?: number): Record<string, unknown> | undefined;
```

Pinned: `alias` is `item_field__<index>` (the position in the included list), not the field name, so no field name can collide with a result key; `mapItemFields` returns `undefined` when `included` is empty and `{}`-free output otherwise (an object with zero keys becomes `undefined` too); a `Date` value becomes `toISOString()`; `column` comes from the existing sanitiser used for item columns. `itemFieldSelects` returns raw fragments with both identifiers double-quoted and any `"` in a column name doubled.

- [ ] **Step 1:** Write failing tests: allowed types pass; `hidden` + include throws naming the field and the context; each disallowed type throws; `includedSearchFields` keeps declaration order and ignores `search: { include: false }` and `search: {}`; `itemFieldSelects` output for fields named `price`, `order`, `name`; `mapItemFields` keeps `false` and `0`, drops `null` / `undefined` / `""`, converts a `Date`, returns `undefined` for no included fields and for all-empty values; `truncateItemFields` cuts a 501-character string to 500 + `…`, leaves 500 alone, leaves numbers and booleans alone, returns `undefined` for `undefined`.
- [ ] **Step 2:** Run `npm test -- src/exulu/search-fields.test.ts`; expect failure (module missing).
- [ ] **Step 3:** Implement the module, add `search?: { include?: boolean }` to the field type with a doc comment (what it does, that the value reaches every agent that searches the context), and call `assertSearchIncludeAllowed` in the `ExuluContext` constructor.
- [ ] **Step 4:** Run the test and `npm run type-check`.
- [ ] **Step 5:** Commit `feat(contexts): search.include flag on context fields`.

### Task 2: vectorSearch returns item_fields

**Files:**
- Modify: `src/graphql/resolvers/vector-search.ts`
- Modify: `src/graphql/resolvers/expand-neighbours.ts`, `src/graphql/resolvers/expand-neighbours.test.ts`
- Modify: `src/graphql/schemas/index.ts` (chunk result types gain `item_fields: JSON`)
- Test: `src/graphql/resolvers/vector-search-item-fields.test.ts` (or extend an existing test file if one covers the result mapping)

**Interfaces:**
- Consumes: `includedSearchFields`, `itemFieldSelects`, `mapItemFields` (Task 1).
- Produces: `VectorSearchChunkResult.item_fields?: Record<string, unknown>`.

Pinned: compute `included` once per call from `context.fields`; when it is empty, no select list changes. Add the fragments to **every** select list that selects `items.*` columns (the base query near the top and the hybrid query's own selects — read the whole function and list each place in the report). In the result mapping add `...(itemFields && { item_fields: itemFields })`. Neighbour rows copy `item_fields` from their parent hit exactly as they copy the other `item_*` values. Extract the row → result mapping into a small exported pure function if that is what makes it testable without a database.

- [ ] **Step 1:** Write failing tests: the result mapping attaches `item_fields` from aliased columns and omits the key without included fields; a neighbour row gets its parent's `item_fields` (extend `expand-neighbours.test.ts`); if the select construction can be tested with the repo's existing query-builder mock style, assert the fragments appear in each select list for `cosineDistance`, `tsvector` and `hybridSearch`, and that the SQL is unchanged for a context without included fields.
- [ ] **Step 2:** Run the tests; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test -- src/graphql/resolvers` and `npm run type-check`.
- [ ] **Step 5:** Commit `feat(search): return included item fields with every chunk`.

### Task 3: Agentic retrieval output, description, docs

**Files:**
- Modify: `ee/agentic-retrieval/pipeline/index.ts` (+ its test file)
- Modify: docs under `mintlify-docs/` (the context-fields reference and the search reference; find the pages that document field options and the vector search result)

**Interfaces:**
- Consumes: `truncateItemFields` (Task 1); `item_fields` on chunks (Task 2).

Pinned: `serializeOutput` applies `truncateItemFields` to every chunk at the top level and per step; `stripSourceReferences` does not remove `item_fields`. The tool description gains one sentence only when at least one of the agent's searched contexts includes a field: `Results may carry "item_fields": current values of the item that are not part of the text; you may quote them.` Docs: the option, the allowed types, that values are current at query time and are not searchable, and — in a callout — that an included field's value reaches every agent that searches the context, including agents on public surfaces.

- [ ] **Step 1:** Write failing tests: serialised output keeps `item_fields` with sources shown and with sources hidden (while `item_id` / `item_name` are gone); a 600-character string is cut in the output and the original chunk object is not mutated; the description contains the sentence only when a context includes a field.
- [ ] **Step 2:** Run the pipeline tests; expect failures.
- [ ] **Step 3:** Implement; write the docs.
- [ ] **Step 4:** Run `npm test -- ee/agentic-retrieval` and `npm run type-check`; then the whole suite once (`npm test`).
- [ ] **Step 5:** Commit `feat(retrieval): show included item fields to the agent; docs`.
