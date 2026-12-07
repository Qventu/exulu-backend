# API Keys for Non-Super-Admins Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A non-super-admin with role right `api: "write"` can create, edit and delete API keys that never carry more rights than the issuer has.

**Architecture:** API keys stay `users` rows of `type: "api"` written through the generic `users*` GraphQL mutations. A new pure rules module decides what a non-super-admin issuer may write; `createMutations` calls it at the four user write entry points. The `roles` table gets the write guard it lacks. The frontend Keys dialog mirrors the rules through one small pure helper.

**Tech Stack:** Backend: TypeScript, knex, jest (`npm test -- <path>`), `npm run type-check`. Frontend: Next.js, next-intl, vitest (`npm test -- <path>`), eslint.

**Spec:** `docs/superpowers/specs/2026-12-07-api-keys-for-non-super-admins-design.md`

## Global Constraints

- Worktrees: backend `../backend-key-issuers` on branch `feature/api-keys-non-super-admin` from `develop`; frontend `../frontend-key-issuers` on the same branch name from `main`. Symlink `node_modules` from the primary checkouts. No edits in the primary checkouts.
- Super-admin behaviour is unchanged everywhere.
- Creating a human user stays super-admin-only, with the existing message `You are not authorized to create users`.
- Refuse, never silently strip: a non-super-admin sending a field or value they may not set gets an error.
- Backend `npm run type-check` must report exactly the same 8 errors as on `develop` (compare identities, not just the count).
- Jest runs single-process for these files (`--runInBand`); no parallel process fan-out.
- No commits to `develop`/`main`, no push. Commit per task on the feature branches.
- Frontend: no violet accents; reuse existing components.

## Review Focus

1. A non-super-admin omits `scope_mode` on create (absent means admin scope at request time) → refused. Test in Task 2.
2. `agent_ids` arrives as a JSON string or with duplicate ids → parsed and de-duplicated before the readability count, not rejected as "unreadable". Test in Task 2.
3. Issuer's `role` is an unhydrated uuid string or missing (auth could not load the role row) → treated as no rights, refused. Test in Task 2.
4. A non-super-admin edits a key and sends `role: null` (detail panel "clear role") on an admin-scope key → refused, a role is required. Test in Task 2.
5. Deleting or updating an id that does not exist as a non-super-admin → "Record not found", not a crash on `existing.type`. Test in Task 4.

---

### Task 1: Guard writes to the `roles` table

**Files:**
- Modify: `src/graphql/mutations/index.ts` (end of `createMutations`, next to the `apiWrites` wrapper around line 1877)
- Test: `src/graphql/mutations/roles-write-guard.test.ts` (mock setup copied from `api-writes-guard.test.ts`)

**Interfaces:**
- Produces: for the table with `name.plural === "roles"`, the mutations `rolesCreateOne`, `rolesCopyOneById`, `rolesUpdateOne`, `rolesUpdateOneById`, `rolesRemoveOneById`, `rolesRemoveOne` throw `Only super admins or users with users write access can change roles.` unless `context.user.super_admin === true` or `context.user.role?.users === "write"`.

- [ ] **Step 1: Write the failing tests**

```ts
it.each(MUTATION_KEYS)("%s refuses a user without users:write", async (key) => {
  await expect(
    roleMutations[key](null, { id: ROLE_ID, where: [], input: { agents: "write" } },
      ctx({ id: 2, super_admin: false, role: { id: "r", agents: "write", users: "read" } }), {}),
  ).rejects.toThrow("Only super admins or users with users write access can change roles.");
});
it("lets users:write and super admins through the guard", async () => {
  // inner mutation may fail later on the mock db; assert the guard message is NOT the error
});
```

- [ ] **Step 2: Run** `npm test -- src/graphql/mutations/roles-write-guard.test.ts --runInBand` — expected: the refusal tests FAIL (this proves the gap). If they already pass, stop, delete the test, note in the spec that the gap does not exist, skip the rest of this task.
- [ ] **Step 3: Implement** the wrapper, same shape as the `apiWrites` loop.
- [ ] **Step 4: Run the test** — expected PASS.
- [ ] **Step 5: Commit** `fix(roles): require super admin or users:write to change roles`

### Task 2: Issuer rules module

**Files:**
- Create: `src/graphql/utilities/api-key-issuer-rules.ts`
- Test: `src/graphql/utilities/api-key-issuer-rules.test.ts`

**Interfaces:**
- Produces:

```ts
export const API_KEY_CREATE_FIELDS = ["firstname","name","type","apikey","email","role","scope_mode","agent_ids","team","project"] as const;
export const API_KEY_UPDATE_FIELDS = ["firstname","name","team","project","role","scope_mode","agent_ids"] as const;

/** Human, non-super-admin, hydrated role with api === "write". Super admins are handled by callers. */
export function canIssueApiKeys(user: User | undefined): boolean;
/** role.users === "write" on a hydrated role. */
export function canAssignRoles(user: User | undefined): boolean;

export interface IssuerDeps {
  roleExists: (roleId: string) => Promise<boolean>;
  /** How many of these distinct agent ids the issuer can read. */
  countReadableAgents: (ids: string[]) => Promise<number>;
}

/** Returns the input to insert (super_admin: false, role resolved). Throws on any violation. */
export function prepareApiKeyCreate(issuer: User, input: Record<string, unknown>, deps: IssuerDeps): Promise<Record<string, unknown>>;

/** `existing` is the stored users row. Returns the input to write. Throws on any violation. */
export function prepareApiKeyUpdate(issuer: User, existing: Record<string, unknown>, input: Record<string, unknown>, deps: IssuerDeps): Promise<Record<string, unknown>>;

/** Throws unless the issuer may delete this stored key. */
export function assertApiKeyRemovable(issuer: User, existing: Record<string, unknown>): void;
```

Rules (all for a non-super-admin issuer; callers never invoke these for super admins):
- Issuer must pass `canIssueApiKeys`; an issuer with `type === "api"` never passes. Error: `You are not authorized to manage API keys.`
- Create: `input.type` must be `"api"`, else `You are not authorized to create users`. Keys outside `API_KEY_CREATE_FIELDS` → `Field "<key>" cannot be set on an API key by a non-super-admin.` (this covers `super_admin`, even when sent as `false`... exception: `super_admin: false` is tolerated and dropped, because the current frontend always sends the field).
- `scope_mode` must be `"admin"` or `"agents"`; missing → `scope_mode is required ("admin" or "agents").`
- Scope `"agents"`: `agent_ids` (array, or JSON string of one) de-duplicated, non-empty, and `countReadableAgents(ids) === ids.length`, else `API key can only be scoped to agents you have access to.` Result has `role` removed.
- Scope `"admin"`: role = `input.role` or the issuer's own role id. A role different from the issuer's own needs `canAssignRoles`, else `You can only issue API keys with your own role.` Role must satisfy `roleExists`, else `Role not found.`
- Result always has `super_admin: false`.
- Update: `existing.super_admin === true` or `existing.type !== "api"` → `Only super admins can change this key.` / not handled here (caller only routes api rows). Keys outside `API_KEY_UPDATE_FIELDS` refused with the field message. The effective scope is `input.scope_mode ?? existing.scope_mode`, and the scope rules above run against the merged values whenever `role`, `scope_mode` or `agent_ids` is in the input. `role: null` on admin scope → `An API key with role scope needs a role.`
- Remove: `existing.super_admin === true` → `Only super admins can delete this key.`

- [ ] **Step 1: Write the failing tests.** One `it` per rule line above plus the Review Focus cases 1–4. Fixtures: `OWN = "role-own"`, `OTHER = "role-other"`; issuer `{ id: 2, type: "user", super_admin: false, role: { id: OWN, api: "write" } }`; a `users: "write"` variant; deps as `jest.fn`. Representative assertions:

```ts
await expect(prepareApiKeyCreate(issuer, { ...base, scope_mode: "admin", super_admin: true }, deps))
  .rejects.toThrow('Field "super_admin" cannot be set');
expect(await prepareApiKeyCreate(issuer, { ...base, scope_mode: "admin" }, deps))
  .toMatchObject({ role: OWN, super_admin: false });
await expect(prepareApiKeyCreate(issuer, { ...base, scope_mode: "admin", role: OTHER }, deps))
  .rejects.toThrow("You can only issue API keys with your own role.");
expect(await prepareApiKeyCreate(roleAssigner, { ...base, scope_mode: "admin", role: OTHER }, deps))
  .toMatchObject({ role: OTHER, super_admin: false });
await expect(prepareApiKeyCreate(issuer, { ...base }, deps)).rejects.toThrow("scope_mode is required");
await expect(prepareApiKeyCreate({ ...issuer, role: OWN }, { ...base, scope_mode: "admin" }, deps))
  .rejects.toThrow("not authorized to manage API keys");
```

- [ ] **Step 2: Run** `npm test -- src/graphql/utilities/api-key-issuer-rules.test.ts --runInBand` — expected FAIL (module missing).
- [ ] **Step 3: Implement** the module. Pure: no db import, everything through `deps`.
- [ ] **Step 4: Run the test** — expected PASS.
- [ ] **Step 5: Commit** `feat(keys): issuer rules for API keys created by non-super-admins`

### Task 3: Wire create

**Files:**
- Modify: `src/graphql/mutations/index.ts:626-628` (`usersCreateOne` guard)
- Test: `src/graphql/mutations/api-key-issuer-create.test.ts` (mock setup from `validate-write-access.test.ts`)

**Interfaces:**
- Consumes: `canIssueApiKeys`, `prepareApiKeyCreate`, `IssuerDeps` from Task 2.
- Produces: a module-private `issuerDeps(db, user): IssuerDeps` in `index.ts` — `roleExists` via `db.from("roles").where({ id }).first()`, `countReadableAgents` via `applyAccessControl(<agents table definition>, db.from("agents").whereIn("id", ids), user)` counted. Reused by Task 4.

- [ ] **Step 1: Write the failing tests** against `createMutations(usersTable, ...)["usersCreateOne"]`:
  - non-super-admin with `api: "write"`, valid agents-scope input → reaches the insert; captured insert has `super_admin: false`.
  - same user, `super_admin: true` in input → rejects with the field message; nothing inserted.
  - non-super-admin without `api` right → `You are not authorized to manage API keys.`
  - non-super-admin, `type: "user"` → `You are not authorized to create users`.
  - super admin with `super_admin: true` → insert keeps `super_admin: true`.
- [ ] **Step 2: Run** — expected FAIL on the first test ("not authorized to create users").
- [ ] **Step 3: Implement:** for the user table and a non-super-admin, replace the unconditional throw with `input = await prepareApiKeyCreate(context.user, input, issuerDeps(db, context.user))`, placed before `encryptSensitiveFields`' result is used for anything else and before the password/email handling.
- [ ] **Step 4: Run** the new test and `validate-write-access.test.ts`, `user-self-service-write.test.ts` — expected PASS.
- [ ] **Step 5: Commit** `feat(keys): let api:write users create bounded API keys`

### Task 4: Wire update and delete

**Files:**
- Modify: `src/graphql/mutations/index.ts` — `validateWriteAccess` (line ~338), `usersUpdateOne`, `usersUpdateOneById`, `usersRemoveOneById`, `usersRemoveOne`
- Test: `src/graphql/mutations/api-key-issuer-write.test.ts`

**Interfaces:**
- Consumes: `prepareApiKeyUpdate`, `assertApiKeyRemovable`, `canIssueApiKeys` (Task 2); `issuerDeps` (Task 3).

Behaviour for the users table and a non-super-admin caller, in all four mutations: load the target row first (`Record not found` if absent). If `row.type === "api"`: the entity-type gate in `validateWriteAccess` passes when the caller has `users: "write"` **or** `canIssueApiKeys`; then update runs `prepareApiKeyUpdate` and writes its result, remove runs `assertApiKeyRemovable`. These rules apply to every non-super-admin touching an api row, including `users: "write"` holders. Rows of any other type keep today's path untouched (including self-service writes).

- [ ] **Step 1: Write the failing tests:**
  - `api: "write"` only (no `users` right) updates `team` on a normal key → write happens.
  - same user updates a `super_admin: true` key → `Only super admins can change this key.`
  - same user sends `apikey` or `super_admin` on update → refused.
  - same user deletes a normal key → delete happens; deletes a super-admin key → `Only super admins can delete this key.`
  - `users: "write"` user changes `scope_mode` from `"agents"` to `"admin"` with a foreign role → allowed (may assign roles), result never has `super_admin`.
  - `api: "write"` user updates a human user row → today's `Access control error`.
  - unknown id → `Record not found` (Review Focus 5).
  - `user-self-service-write.test.ts` still passes unchanged.
- [ ] **Step 2: Run** — expected FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** all tests under `src/graphql/mutations` and `src/graphql/utilities` with `--runInBand` — expected PASS. Run `npm run type-check` — exactly the 8 `develop` errors.
- [ ] **Step 5: Commit** `feat(keys): bounded edit and delete of API keys for api:write users`

### Task 5: Frontend Keys dialog and detail panel

**Files (in `../frontend-key-issuers`):**
- Create: `app/(application)/keys/issuer.ts`, `app/(application)/keys/issuer.test.ts`
- Modify: `app/(application)/keys/hooks.ts`, `components/key-create-dialog.tsx`, `components/key-detail-panel.tsx`, `messages/en.json`, `messages/de.json`

**Interfaces:**
- Produces:

```ts
export interface KeyIssuer { super_admin: boolean; role?: (UserRole & { id?: string }) | null }
export interface IssuerCapabilities {
  superAdmin: boolean;      // may issue super-admin keys, free role choice
  canPickRole: boolean;     // superAdmin || role.users === "write"
  ownRoleId: string | null;
}
export function issuerCapabilities(user: KeyIssuer): IssuerCapabilities;
/** True when this viewer may edit/delete the given key. */
export function canManageKey(caps: IssuerCapabilities, key: { super_admin?: boolean | null }): boolean;
```

- [ ] **Step 1: Write failing vitest cases** for `issuerCapabilities` (super admin; `api:write` only → `canPickRole: false`, `ownRoleId` set; `users:write` → `canPickRole: true`) and `canManageKey` (non-super-admin + super-admin key → false).
- [ ] **Step 2: Run** `npm test -- app/\(application\)/keys/issuer.test.ts` — expected FAIL.
- [ ] **Step 3: Implement `issuer.ts`.**
- [ ] **Step 4: Wire it in.**
  - First confirm the session user on the client carries `role.id`, `role.api`, `role.users` (see the stale comment in `keys/layout.tsx`); if not, extend the server-side auth role selection so it does, and remove the stale comment.
  - `hooks.ts` `createKey`: send `super_admin: true` only when `caps.superAdmin && scopeMode === "admin"`; otherwise omit the variable. For a non-super-admin in admin scope send `role: caps.canPickRole ? input.roleId || caps.ownRoleId : caps.ownRoleId`.
  - Create dialog, non-super-admin: card title key `create.scopeRoleTitle` = "Role" / "Rolle"; description key `create.scopeRoleDescription` = "Acts with the rights of the selected role. Never a super admin." / "Handelt mit den Rechten der gewählten Rolle. Nie als Super-Admin."; role selector preset to `ownRoleId` and `disabled` when `!canPickRole`, with helper key `create.roleLockedHint` = "Keys you issue use your own role." / "Von dir ausgestellte Keys nutzen deine eigene Rolle." Super admins keep today's copy.
  - Detail panel: when `!canManageKey(...)`, role selector, attribution selects and the delete button are disabled, with key `detail.superAdminKeyReadOnly` = "Only super admins can change this key." / "Nur Super-Admins können diesen Key ändern." The keys list query must select `super_admin` for this.
- [ ] **Step 5: Verify** `npm test -- app/\(application\)/keys lib/rights.test.ts` PASS and `npx eslint "app/(application)/keys"` clean.
- [ ] **Step 6: Commit** `feat(keys): role-bounded key creation for non-super-admins`

### Task 6: Whole-branch review and handoff

- [ ] Fresh reviewer over both branches against the spec, diff packaged three-dot against the merge base. Fix findings.
- [ ] Report: what is verified by tests, and what is owed manually (browser check as a non-super-admin with `api: "write"`: create an agents key and a role key, call an agent with each, edit, delete; try the same against a super-admin key).
