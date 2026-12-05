# Item fields returned with search results — design

**Status:** draft for approval
**Date:** 2026-12-04
**Author:** daniel.claessen (with Claude Fable 5.2)

## Intent

A context's chunk text is what gets embedded. Anything an agent should see in a
search hit has to be in that text today, because a search result carries only the
chunk content, the chunk metadata (frozen at embedding time) and the item's id, name
and external id.

That forces a bad choice for values that change often but do not describe the item:
a price, a stock flag, a status, a date. Put them in the chunk text and every change
re-embeds the item; leave them out and the agent never sees them in a search hit.

The operator's idea: a context field can be marked so that **its current value is
returned with every chunk of its item**, without being part of the chunk text. The
value is read from the items table at query time, so it is always current and never
causes an embedding.

## Facts (source at v5.25.0)

- `vectorSearch` (`src/graphql/resolvers/vector-search.ts`) already left-joins the
  items table to the chunks for every method (`chunks.source = items.id`) and selects
  `items.id`, `items.name`, `items.external_id`, `items."updatedAt"`, `items."createdAt"`.
  Access control and item filters run on that same join.
- The result type `VectorSearchChunkResult` has no slot for other item fields.
- The agentic retrieval tool serialises chunks for the model in
  `ee/agentic-retrieval/pipeline/index.ts`; with sources hidden it strips `item_id`,
  `item_name`, `item_external_id`, `context`, `chunk_id`, `chunk_index`.
- Neighbour expansion (`expand-neighbours.ts`) fetches additional chunk rows with their
  own select list.
- Context fields are declared as `{ name, type, … }` with optional flags such as
  `hidden`, `index`, `unique`, `editable`, `calculated`.

## Goals

- One flag on a field definition makes that field's current value part of every search
  result chunk of its item, in the GraphQL search result and in what the agentic
  retrieval tool shows the model.
- No effect on chunking, embedding, ranking or reranking.
- Contexts without flagged fields behave and perform exactly as today.

## Non-goals

- Making the values searchable. They are not in the text or the vector; filtering by
  them is what item filters and the find tool are for.
- Per-agent control over which flagged fields an agent sees.
- Returning fields of related items or computed values.

## Anti-goals

- A flagged field must never be returned for an item the caller may not read. The
  values come from the same joined row the access predicate already governs.
- A `hidden` field must never become visible through this flag.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| A (chosen) | A boolean on the field definition; `vectorSearch` adds the flagged columns to its existing select and returns them as `item_fields` on each chunk | Declared once where the field is declared, one extra column per flagged field in a query that already joins the table, works for every caller of `vectorSearch` |
| B | A context-level list `configuration.returnFields: string[]` | Same effect, but a second place that names fields and can drift from the field list |
| C | Refresh chunk metadata from the item on every item update | No query change, but turns every value change into a chunk write, and the metadata of expanded neighbours and old chunks can still be stale |
| D | The agent calls a get-item tool per hit | Works today for agents with read tools, costs one tool call per hit, and is unavailable on public surfaces |

## Decisions

| # | Decision | Reason |
|---|---|---|
| D1 | New optional field property `search?: { include?: boolean }` (default: not included). Written as `{ name: "price", type: "number", search: { include: true } }` | The operator's choice of shape: single words in a nested object, so further search-related settings of a field have a place to go |
| D2 | The flag is allowed on `shortText`, `text`, `number`, `boolean`, `date` and `enum` fields. A context whose definition flags a `hidden` field or a field of any other type (`file`, `json`, `code`, `markdown`, `longText`, `uuid`) throws at construction with a message naming the field | Anti-goal for `hidden`; the other types are either not content (file key, uuid) or unbounded, and nobody needs them yet |
| D3 | `vectorSearch` selects each flagged column from the joined items row (`items.<column> as item_field__<name>`) in every select list that selects item columns (the base query and the hybrid query's own selects), and maps them into `item_fields: Record<string, unknown>` on `VectorSearchChunkResult`. Neighbour-expansion rows come from a chunks-only query and copy `item_fields` from the hit of the same item they expand, as they already do for the other `item_*` values. The key is the field name as declared. The property is absent when the context flags nothing | One place; every caller gets it (GraphQL search, agentic retrieval, session-items search) |
| D4 | Values are returned as the database driver delivers them, with one conversion: a `date` becomes an ISO string. Numbers stay numbers, booleans stay booleans. `null` and empty strings are left out of `item_fields`; **`false` and `0` are kept** | Small payloads; the model should not read "null" as information, but "not available" and "price 0" are information. No new normalisation layer |
| D5 | The agentic retrieval tool keeps `item_fields` on each chunk it shows the model, also when sources are hidden (`stripSourceReferences` does not remove it). A string value longer than 500 characters is cut with an ellipsis in the tool output only | The values are content the admin chose to show, not a source reference; the cut protects the model's context from a carelessly flagged long-text field |
| D6 | The tool description gains one sentence when at least one searched context flags fields: the result's `item_fields` hold current values of the item that are not part of the text | The model needs to know it may quote them and that they are current |
| D7 | GraphQL: the chunk result type gains `item_fields: JSON` | API consumers and the IMP search view |
| D8 | IMP context view (frontend repo): the field list shows a badge "in search results" for flagged fields; the search test view shows `item_fields` under each hit. Read-only; the flag is set in code | Admins must be able to see what a context gives away |
| D9 | Documentation states plainly: a flagged field's value reaches every agent that searches the context, including agents on public surfaces. Sensitive values belong in a context that only internal agents are assigned | The flag is per context, not per agent |

## Components

- Field type definition and `ExuluContext` constructor validation (D1, D2) + test.
- `src/graphql/resolvers/vector-search.ts` and `expand-neighbours.ts` (D3, D4) + tests:
  flagged field present for each method, absent without flags, current after an item
  update without re-embedding, not returned for an item filtered out by access control,
  present on expanded neighbours.
- `ee/agentic-retrieval/pipeline/index.ts` serialisation and description (D5, D6) + tests,
  including the hidden-sources case and the 500-character cut.
- GraphQL schema and types (D7).
- Docs: context fields reference, search reference (D9). No customer or instance names
  in specs, fixtures, commits or the PR.
- Frontend repo: D8.

## Calls to check (mine, not agreed)

2. Flagged values are also returned when sources are hidden from external users (D5).
3. The 500-character cut in the tool output.
4. The flag is set in code only, not editable in the IMP (D8).

## Left to the builder

- How the flagged columns are aliased and mapped (one alias per field versus a
  `jsonb_build_object`).
- The reranker's input stays exactly as today (item name and chunk text).
- `session-items-retrieval-tool.ts` gets the property on its results if it goes through
  `vectorSearch`; its rendered output is not changed by this design.
- Wording of the tool-description sentence.
