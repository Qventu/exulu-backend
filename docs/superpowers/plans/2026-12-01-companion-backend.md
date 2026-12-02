# Companion server, part 1: backend boundary — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The backend recognises requests forwarded by a companion server and, for those, lets only external accounts read and update explicitly granted context items; shares can be marked for external release; an admin endpoint reports whether the companion is connected.

**Architecture:** The companion adds `x-exulu-companion: <key>` to what it forwards. The GraphQL context function validates the key and marks the user (`via_companion`). An Apollo plugin refuses every root field outside a small allowlist; the three existing row-rights checks read the marker and stop honouring `public`, creator and non-RBAC shortcuts. Everything without the header behaves as today.

**Tech Stack:** TypeScript, Express, Apollo Server 4, knex, jest (colocated `*.test.ts`, heavy `jest.mock`, SQL asserted via `knex(...).toString()` as in `src/graphql/resolvers/apply-filters.test.ts`).

**Spec:** `docs/superpowers/specs/2026-12-01-companion-server-design.md` (§4, §8, §10). Parts 2 (frontend) and 3 (companion image) get their own plans; this one defines the contracts they consume.

## Global Constraints

- Branch `feature/companion-boundary` from `develop`. Conventional Commits.
- Header name: `x-exulu-companion`. Environment: `EXULU_COMPANION_HOST`, `EXULU_COMPANION_KEY`. Do not touch or reuse `COMPANION_S3_*` (Uppy, unrelated).
- A request **without** the header must behave exactly as before. Every changed function gets a test proving that.
- "External" is `isExternalUser(user)` from `src/exulu/external-rate-limit.ts` (role name `external`). Do not introduce another definition.
- Allowed through the companion, on context-item tables only: `<plural>Pagination`, `<singular>ById`, `<plural>UpdateOneById`, plus root `__typename`. Nothing else, including introspection.
- Via companion, only rbac grants (user, role, team) give access. `rights_mode: public`, `created_by`, `private`, and "table has no RBAC" do not.
- Via companion, an update containing `rights_mode`, `RBAC` or `created_by` is refused (not silently stripped).
- No key, hash or host secret is ever returned by an endpoint or logged.
- Run before each commit: `npx jest <changed test files>`, `npm run type-check`, `npm run lint:errors`.

## Review Focus

1. Header present while `EXULU_COMPANION_KEY` is unset or of different length → must be refused as invalid, never treated as "no header". (Task 1)
2. Aliases, fragments and multi-field documents hiding a forbidden root field (`a: usersPagination`, `...F` on `Query`) → whole operation refused. (Task 2)
3. External user with no team (`user.team` undefined) via companion → empty result, no SQL error, no accidental match on `team_id IS NULL`. (Task 3)
4. Update whose input carries `rights_mode` equal to the current value, or `RBAC: null` → still refused. (Task 4)
5. Companion host that times out, redirects, or answers HTML → status `unreachable`, HTTP 200 from our endpoint, never a 500. (Task 6)

---

### Task 1: Recognise companion requests

**Files:**
- Create: `src/exulu/companion/request.ts`, `src/exulu/companion/request.test.ts`
- Modify: `types/models/user.ts` (add `via_companion?: boolean` to `User`), `src/exulu/routes.ts:425-443` (GraphQL context function)

**Interfaces:**
- Produces:
  - `export const COMPANION_HEADER = "x-exulu-companion"`
  - `export type CompanionRequestState = "absent" | "valid" | "invalid"`
  - `export const companionRequestState = (headers: Record<string, string | string[] | undefined>, env?: NodeJS.ProcessEnv): CompanionRequestState`
  - `export const admitCompanionUser = (state: CompanionRequestState, user: User): User` — returns the user unchanged for `absent`; throws `Error("Companion key rejected.")` for `invalid`; throws `Error("This account cannot be used through the companion server.")` for `valid` and a non-external user; returns `{ ...user, via_companion: true }` for `valid` and an external user.
  - `User.via_companion?: boolean` — read by Tasks 2–4.

- [ ] **Step 1: Write the failing tests** in `request.test.ts`:

```ts
const env = { EXULU_COMPANION_KEY: "k".repeat(32) } as NodeJS.ProcessEnv;
const ext = { id: 7, email: "a@b.c", role: { name: "external" } } as any;
const staff = { id: 1, email: "s@b.c", role: { name: "default" } } as any;

test("no header is absent", () => expect(companionRequestState({}, env)).toBe("absent"));
test("matching key is valid", () => expect(companionRequestState({ "x-exulu-companion": "k".repeat(32) }, env)).toBe("valid"));
test("wrong key, shorter key, array value are invalid", () => {
  expect(companionRequestState({ "x-exulu-companion": "x".repeat(32) }, env)).toBe("invalid");
  expect(companionRequestState({ "x-exulu-companion": "k" }, env)).toBe("invalid");
  expect(companionRequestState({ "x-exulu-companion": ["k".repeat(32), "k"] }, env)).toBe("invalid");
});
test("header with no key configured is invalid, not absent", () =>
  expect(companionRequestState({ "x-exulu-companion": "anything" }, {} as NodeJS.ProcessEnv)).toBe("invalid"));
test("empty header value is invalid", () => expect(companionRequestState({ "x-exulu-companion": "" }, env)).toBe("invalid"));

test("absent leaves the user untouched", () => expect(admitCompanionUser("absent", staff)).toBe(staff));
test("invalid throws", () => expect(() => admitCompanionUser("invalid", ext)).toThrow("Companion key rejected."));
test("valid refuses staff", () => expect(() => admitCompanionUser("valid", staff)).toThrow("cannot be used through the companion"));
test("valid refuses super admin even with role external missing", () =>
  expect(() => admitCompanionUser("valid", { ...staff, super_admin: true })).toThrow());
test("valid marks an external user", () => expect(admitCompanionUser("valid", ext)).toEqual({ ...ext, via_companion: true }));
```

- [ ] **Step 2: Run** `npx jest src/exulu/companion/request.test.ts` — Expected: FAIL, module not found.
- [ ] **Step 3: Implement** both functions. Compare with `crypto.timingSafeEqual` on equal-length buffers; unequal length is `invalid` without calling it. A `super_admin` user is refused even if their role is `external`.
- [ ] **Step 4: Wire into the GraphQL context** in `routes.ts`: after authentication succeeds, `user: admitCompanionUser(companionRequestState(req.headers), authenticationResult.user)`. Errors thrown here surface as the existing context-creation failure.
- [ ] **Step 5: Run** the test file, `npm run type-check`, `npm run lint:errors` — Expected: PASS.
- [ ] **Step 6: Commit** `feat(companion): recognise requests forwarded by the companion server`

### Task 2: Default-deny operation allowlist

**Files:**
- Create: `src/exulu/companion/operation-guard.ts`, `src/exulu/companion/operation-guard.test.ts`
- Modify: `src/exulu/routes.ts:414-418` (`new ApolloServer({... plugins })`)

**Interfaces:**
- Consumes: `User.via_companion` (Task 1); `convertContextToTableDefinition(context)` from `src/graphql/utilities/convert-context-to-table-definition.ts`.
- Produces:
  - `export const companionAllowedOperations = (tables: ExuluTableDefinition[]): Set<string>` — for each table: `` `${plural}Pagination` ``, `` `${singular}ById` ``, `` `${plural}UpdateOneById` `` with names lower-cased exactly as `createQueries` / `createMutations` build them.
  - `export const rootFieldNames = (document: DocumentNode, operationName?: string | null): string[]` — real field names (not aliases) of the selected operation's root selection set, with fragment spreads and inline fragments expanded.
  - `export const companionOperationGuard = (allowed: Set<string>): ApolloServerPlugin<{ user: User }>` — in `didResolveOperation`: if `contextValue.user.via_companion`, every name from `rootFieldNames` must be in `allowed` or equal `__typename`; otherwise throw `GraphQLError("This operation is not available through the companion server.", { extensions: { code: "FORBIDDEN" } })`.

- [ ] **Step 1: Write the failing tests.** Use `parse` from `graphql` and tables `[{ name: { singular: "sea_variations_item", plural: "sea_variations_items" } }]`:

```ts
const allowed = companionAllowedOperations(tables as any);
test("allowlist is exactly three names per table", () =>
  expect([...allowed].sort()).toEqual(["sea_variations_itemById", "sea_variations_itemsPagination", "sea_variations_itemsUpdateOneById"].sort()));

const names = (q: string, op?: string) => rootFieldNames(parse(q), op);
test("alias does not hide the field", () => expect(names("{ a: usersPagination { items { id } } }")).toEqual(["usersPagination"]));
test("fragments are expanded", () =>
  expect(names("query { ...F } fragment F on Query { usersPagination { items { id } } sea_variations_itemsPagination { items { id } } }"))
    .toEqual(["usersPagination", "sea_variations_itemsPagination"]));
test("inline fragments are expanded", () => expect(names("{ ... on Query { __schema { types { name } } } }")).toEqual(["__schema"]));
test("the named operation is the one inspected", () =>
  expect(names("query A { sea_variations_itemsPagination { items { id } } } query B { usersPagination { items { id } } }", "B")).toEqual(["usersPagination"]));
```

  And through a real server (`new ApolloServer({ typeDefs, resolvers, plugins: [companionOperationGuard(allowed)] })` with stub resolvers, `executeOperation(..., { contextValue: { user } })`):

```ts
// via_companion: true
// allowed query resolves; allowed mutation resolves; `{ __typename }` resolves
// each of these returns errors[0].extensions.code === "FORBIDDEN" and the stub resolver was NOT called:
//   { usersPagination { items { id } } }
//   mutation { sea_variations_itemsCreateOne(input: {}) { item { id } } }
//   mutation { sea_variations_itemsRemoveOneById(id: "1") { id } }
//   { __schema { types { name } } }       { __type(name: "Query") { name } }
//   { sea_variations_itemsPagination { items { id } } usersPagination { items { id } } }   // one bad field refuses all
// via_companion absent: every operation above resolves as before
```

- [ ] **Step 2: Run** `npx jest src/exulu/companion/operation-guard.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the three exports.
- [ ] **Step 4: Wire** in `routes.ts`: `plugins: [companionOperationGuard(companionAllowedOperations(contexts.map(convertContextToTableDefinition)))]`. `introspection: true` stays; the guard refuses `__schema` / `__type` for companion requests only.
- [ ] **Step 5: Run** tests, type-check, lint — Expected: PASS.
- [ ] **Step 6: Commit** `feat(companion): default-deny operation allowlist for companion requests`

### Task 3: Only explicit grants on read

**Files:**
- Modify: `src/graphql/utilities/access-control.ts` (`applyAccessControl`)
- Test: `src/graphql/utilities/access-control.test.ts` (extend)

**Interfaces:**
- Consumes: `User.via_companion`.
- Produces: `applyAccessControl(table, query, user, field_prefix?)` — unchanged signature. New behaviour only when `user?.via_companion === true`: a table with `RBAC !== true` → `query.whereRaw("1 = 0")`; an RBAC table → the existing `users`, `roles`, `teams` EXISTS branches only, without the `rights_mode = 'public'` and `created_by = user.id` branches.

- [ ] **Step 1: Write the failing tests** (SQL via knex without a connection, as the file already does):

```ts
const ext = { id: 7, role: { id: "r1", name: "external" }, team: { id: "t1" }, via_companion: true } as any;
test("via companion: no public and no created_by branch", () => {
  const sql = applyAccessControl(rbacTable, knex("sea_variations_items"), ext).toString();
  expect(sql).not.toContain(`'public'`);
  expect(sql).not.toContain("created_by");
  expect(sql).toContain(`"rbac"."team_id" = 't1'`);
  expect(sql).toContain(`"rbac"."user_id" = 7`);
});
test("via companion: table without RBAC returns nothing", () =>
  expect(applyAccessControl({ ...rbacTable, RBAC: false }, knex("x_items"), ext).toString()).toContain("1 = 0"));
test("via companion: user without team gets no teams branch and no error", () => {
  const sql = applyAccessControl(rbacTable, knex("sea_variations_items"), { ...ext, team: undefined }).toString();
  expect(sql).not.toContain("team_id");
});
test("without the marker the SQL is byte-identical to before", () => {
  const before = applyAccessControl(rbacTable, knex("sea_variations_items"), { ...ext, via_companion: undefined }).toString();
  expect(before).toContain(`'public'`); expect(before).toContain("created_by");
});
```

  Adjust the quoted fragments to the exact SQL the existing tests in this file assert; the four behaviours are what is fixed.

- [ ] **Step 2: Run** `npx jest src/graphql/utilities/access-control.test.ts` — Expected: the four new tests FAIL.
- [ ] **Step 3: Implement.** Place the companion branch after the agents-scoped-key guard and before the super-admin bypass (a companion user is never super admin, Task 1, but the order must not depend on that).
- [ ] **Step 4: Run** the whole file — Expected: all PASS, existing ones included.
- [ ] **Step 5: Commit** `feat(companion): companion requests read only explicitly granted rows`

### Task 4: Only explicit grants on write; rights fields locked

**Files:**
- Modify: `src/graphql/mutations/index.ts` (`validateWriteAccess` ~332-480; `UpdateOneById` ~854), `src/utils/check-item-write-access.ts`
- Test: create `src/graphql/mutations/companion-write.test.ts` (mock set copied from `api-writes-guard.test.ts`), extend the existing test of `check-item-write-access.ts` (create `src/utils/check-item-write-access.companion.test.ts` if none exists)

**Interfaces:**
- Consumes: `User.via_companion`.
- Produces: no signature change. When `user.via_companion === true`:
  - `validateWriteAccess` and `checkItemWriteAccess` skip the `public`, `private` and creator shortcuts and return true only for an rbac row with `rights: "write"` for the user, role or team;
  - `<plural>UpdateOneById` throws `Error("Access rights of a row cannot be changed through the companion server.")` if `args.input` has an own property `rights_mode`, `RBAC` or `created_by` (any value, including `null` or the current value), before any write.

- [ ] **Step 1: Write the failing tests:**

```ts
// checkItemWriteAccess, user = external + via_companion
// record { rights_mode: "public" }                      -> false
// record { rights_mode: "private", created_by: "7" }    -> false
// record { rights_mode: "teams",  created_by: "7" } with no rbac row -> false
// record { rights_mode: "teams" } with rbac Team t1 rights "write"   -> true
// record { rights_mode: "teams" } with rbac Team t1 rights "read"    -> false
// same four records WITHOUT via_companion -> today's results (true, true, true, true/false as before)

// UpdateOneById via companion, row writable by team grant:
// input { subject: "x" }                -> resolves, db update called once
// input { subject: "x", rights_mode: "teams" }  -> throws, db update not called
// input { RBAC: null }                  -> throws
// input { created_by: 7 }               -> throws
// UpdateOneById via companion on a rights_mode "public" row with no grant -> throws (no write access)
```

- [ ] **Step 2: Run** both test files — Expected: FAIL.
- [ ] **Step 3: Implement.** In `UpdateOneById` the rights-field check runs before `delete input.created_by` / RBAC extraction, so it sees the caller's input.
- [ ] **Step 4: Run** `npx jest src/graphql/mutations src/utils` — Expected: all PASS.
- [ ] **Step 5: Commit** `feat(companion): companion requests write only with a grant and cannot change rights`

### Task 5: `external_access` on shares

**Files:**
- Modify: `src/postgres/core-schema.ts:978-1028` (`sharedArtifactsSchema`: boolean `external_access`, default false), `src/exulu/shared-artifacts.ts` (validation helper), `src/exulu/shared-artifact-create-route.ts`, `src/exulu/routes.ts` (PATCH ~5564, `/settings` ~5523)
- Create: `src/exulu/companion/external-share-route.ts` + test
- Test: extend the existing tests next to `shared-artifacts.ts` and the create route

**Interfaces:**
- Produces:
  - Column `shared_artifacts.external_access boolean not null default false` (created by the schema init like other added columns; verify on a database that already has the table).
  - `export const validateExternalAccess = (input: { external_access?: unknown; auth_mode: string; teams?: { name: string }[] }): string | null` in `shared-artifacts.ts` — returns an error text or null. Errors: not a boolean; `true` with `auth_mode !== "regular"` → `"External release requires a login share."`; `true` with a team named `external` among the grants → `"The team \"external\" holds self-registered guests and cannot be used for external release."`.
  - `POST /shared-artifacts` and `PATCH /shared-artifacts/:name` accept `external_access` (400 with the text above). `GET /:name/settings` returns it. `publicMetaFor` / `GET /:name/meta` do **not**.
  - `GET /shared-artifacts/:name/external` — requires a **valid** `x-exulu-companion` header (`companionRequestState`), no user. `204` if the share exists, is not expired, `auth_mode === "regular"` and `external_access === true`; otherwise `404` with the same body as an unknown name. Invalid or absent key → `404` as well (the route does not reveal that it exists). Part 2 (frontend) calls this to decide its 404.

- [ ] **Step 1: Write the failing tests:** the three `validateExternalAccess` errors and the null case; create with `external_access: true` on a `password` share → 400; settings returns the flag; `publicMetaFor` output has no `external_access` key; the `/external` route: 204 for a released regular share with a valid key, 404 for each of {flag false, expired, password share, unknown name, wrong key, no key}.
- [ ] **Step 2: Run** the affected test files — Expected: FAIL.
- [ ] **Step 3: Implement** column, helper, route changes and the new route (registered next to `registerViewerIdentityRoutes`).
- [ ] **Step 4: Run** `npx jest src/exulu` and type-check — Expected: PASS.
- [ ] **Step 5: Commit** `feat(companion): shares can be released for external access`

### Task 6: Status and released list

**Files:**
- Create: `src/exulu/companion/status.ts`, `src/exulu/companion/status.test.ts`, `src/exulu/companion/status-routes.ts`, `src/exulu/companion/status-routes.test.ts`
- Modify: `src/exulu/routes.ts` (register)

**Interfaces:**
- Consumes: env `EXULU_COMPANION_HOST`, `EXULU_COMPANION_KEY`.
- Contract with the companion image (Part 3 implements it): `GET https://<host>/_companion/health` with header `x-exulu-companion: <key>` → `200 {"version": string, "upstream": boolean}`; `upstream` is true only after the companion fetched the IMP's `/config` through the tunnel for this request. Wrong key → `404`.
- Produces:
  - `export type CompanionStatus = { state: "not_configured" } | { state: "unreachable"; host: string; checkedAt: string } | { state: "no_tunnel"; host: string; version: string; checkedAt: string } | { state: "connected"; host: string; version: string; checkedAt: string }`
  - `export const checkCompanion = (deps: { env: NodeJS.ProcessEnv; fetch: typeof fetch; now: () => Date }): Promise<CompanionStatus>` — 5 s timeout, `redirect: "error"`; anything other than a 200 with the JSON shape above is `unreachable`. Never throws.
  - `export const cachedCompanionStatus` — same result reused for 30 s; `?refresh=1` bypasses.
  - `GET /companion/status` → `CompanionStatus` (super admin; others 403).
  - `GET /companion/released` → `{ items: { name: string; teams: { id: string; name: string; users: number }[] }[] }` — shares with `external_access = true`, with the teams granted on each and the count of `type = 'external'` users per team (super admin).

- [ ] **Step 1: Write the failing tests** for `checkCompanion` with a stub `fetch`: host or key missing → `not_configured` and `fetch` not called; 200 `{version:"1.0",upstream:true}` → `connected`; `upstream:false` → `no_tunnel`; rejected promise, abort after timeout, 404, 302, 200 with `text/html`, 200 with `{}` → each `unreachable`; the request carries the key header and targets `https://<host>/_companion/health`. For the routes: non-admin 403; response body never contains the key; second call within 30 s does not call `fetch` again; `refresh=1` does.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx jest src/exulu/companion`, type-check, lint — Expected: PASS.
- [ ] **Step 5: Commit** `feat(companion): status and released-artifacts endpoints`

### Task 7: Prove the boundary end to end, and document it

**Files:**
- Create: `scripts/check-companion-boundary.ts`, `docs/companion-server.md`

**Interfaces:**
- Consumes: everything above, against a locally running backend with the `rbac` licence.

- [ ] **Step 1: Write the script.** Arguments: backend URL, an external user's JWT, the companion key, a context id, the id of one granted row and the id of one ungranted row. It sends real requests with the header and exits non-zero on the first deviation:
  1. granted row readable by id and in pagination; ungranted row absent from both;
  2. update of the granted row succeeds; update of the ungranted row fails; update with `rights_mode` fails;
  3. `CreateOne` (with and without `upsert: true`), `RemoveOneById`, `usersPagination`, `agentsPagination`, `shared_artifactsPagination`, `{ __schema { queryType { name } } }` each return the `FORBIDDEN` error;
  4. the same JWT with a wrong key is refused; a super-admin JWT with the right key is refused;
  5. the same JWT **without** the header still gets today's behaviour for one `public` row (documents the scope decision of spec §4).
- [ ] **Step 2: Run it** against a local backend with seeded data — Expected: prints one `OK` line per check, exit 0. Paste the output into the PR.
- [ ] **Step 3: Write `docs/companion-server.md`:** the two environment variables, the header, the allowlist, what "only explicit grants" means, the `/external`, `/companion/status` and `/companion/released` contracts, the health contract, and one line that `COMPANION_S3_*` is unrelated.
- [ ] **Step 4: Commit** `docs(companion): boundary check script and reference`

---

## Not in this plan

- Frontend (host class `EXULU_COMPANION_HOST`, login restricted to external accounts, share switch, Users → External tab, status page, creating external users with a password) — Part 2. It must first confirm that a super admin can create a verified `type: "external"` user with a password through the existing user mutation; if not, that is a small backend addition in Part 2.
- The companion image, tunnel sidecar and deploy script — Part 3.
- Lax defaults for external accounts on direct backend access (spec §12) — separate design.
