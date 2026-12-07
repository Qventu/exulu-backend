# API keys for non-super-admins — design

Date: 2026-12-07
Size: small change (backend guard + frontend dialog), two repos.

## Intent

A customer admin (CardioScan, 2026-12-07) could not create an API key for
their dev system: the Keys page let them fill in the dialog, the backend
answered "You are not authorized to create users". API keys are `users` rows
of `type: "api"`, and `usersCreateOne` is super-admin-only
(`src/graphql/mutations/index.ts:626`).

Admins should be able to issue keys themselves, as on any other platform,
without that becoming a way to obtain more rights than they already have.

## Goals

- A non-super-admin whose role has `api: "write"` can create, edit and delete
  API keys.
- A key issued by a non-super-admin can never do more than its issuer could.
- The frontend only offers what the backend will accept.

## Non-goals

- Creating human users stays super-admin-only.
- No new role or "owner" concept; no per-key ownership column.
- No change to how keys authenticate or how `scope_mode` is enforced at
  request time.

## Anti-goals

- Any path by which a non-super-admin ends up with a `super_admin: true` key,
  or a key with a stronger role than they could legitimately give themselves.

## How it works today

- Frontend `/keys` is gated on `super_admin || role.api === "write"`
  (`keys/layout.tsx`); the role right exists, the backend ignores it.
- The create dialog sends `super_admin: true` for scope "Admin" and lets the
  user pick any role (`keys/hooks.ts`).
- Updating or deleting a `users` row needs `role.users === "write"`
  (`validateWriteAccess`); changing `super_admin` is super-admin-only
  (`validate-super-admin-update.ts`).
- `roles` has no write guard at all: it is not RBAC, not `apiWrites`, and not
  in `validateWriteAccess`'s list. Read from code, not yet proven by a test:
  any logged-in user can call `rolesUpdateOneById`.

## Approaches

1. **Agents-scoped keys only for non-super-admins.** Smallest and safest;
   leaves every automation that writes data dependent on a super admin.
2. **Agents-scoped keys plus role-bounded keys** — chosen (Daniel,
   2026-12-07). Matches other platforms: a key carries at most its issuer's
   rights.
3. **A dedicated `apiKeysCreate` mutation** instead of extending the generic
   `usersCreateOne`. Cleaner in isolation, but the frontend, the update and
   delete paths all go through the generic users mutations; a second path
   would have to duplicate their handling. Rejected.

## Design

### Who may issue keys

Super admins (unchanged), and logged-in human users whose role has
`api: "write"`. A non-super-admin API key cannot issue keys (my call: keeps
key creation tied to a person).

### Rules for a non-super-admin issuer (server-enforced)

Daniel's decisions:

- **Role:** the key gets the issuer's own role. The issuer may pick a
  different role only if they hold `users: "write"`, because that right
  already lets them assign roles to users, themselves included.
- **Never super admin:** `super_admin` is forced to `false`.

My calls:

- `type` must be `"api"`; `scope_mode` must be given and be `"admin"` or
  `"agents"` (absent means admin today, so it may not be omitted).
- Scope `"agents"`: `agent_ids` is non-empty and every id is an agent the
  issuer can read (same access control as the agents list). No role stored.
- Scope `"admin"` (role-bounded): a role is required; if none is sent, the
  issuer's own role is used. The chosen role must exist.
- Only these input fields are accepted from a non-super-admin: `firstname`,
  `name`, `type`, `apikey`, `email`, `role`, `scope_mode`, `agent_ids`,
  `team`, `project`. Anything else is refused, not silently stripped.

### Editing and deleting keys

- A non-super-admin with `api: "write"` may update and delete `users` rows of
  `type: "api"` that are not super-admin keys, without needing
  `users: "write"`.
- A key with `super_admin: true` can only be changed or deleted by a super
  admin.
- On update, a non-super-admin may change `firstname`, `team`, `project`,
  and `role`, `scope_mode`, `agent_ids` under the same rules as on create.
  `apikey`, `email`, `type` and `super_admin` are refused.
- Human user rows keep today's rules.

### Roles table (prerequisite)

The role rule only means something if roles themselves are protected. Writes
to `roles` (create, copy, update, remove) require super admin or
`users: "write"`. A failing test proves the gap first; if the test shows the
gap does not exist, this section is dropped.

### Frontend (`app/(application)/keys`)

- Create dialog for a non-super-admin: the "Admin" card becomes "Role" with
  copy saying the key acts with the selected role; the role selector shows
  the own role, locked, unless the user has `users: "write"`.
  `super_admin` is no longer sent by non-super-admins. Super admins see the
  dialog as today.
- Detail panel: super-admin keys are read-only for non-super-admins.
- Backend refusals surface as the existing error toast.

## Left to the builder

- Where the issuer rules live (a small pure function next to
  `validate-super-admin-update.ts`, unit-tested, is the obvious shape).
- Confirming that the frontend session really carries `role.api` and
  `role.users` (an old comment in `keys/layout.tsx` says it may not), and
  fixing that if it does not.
- Exact UI copy.

## Verification

- Backend unit tests for every rule above, written failing-first, including
  the escalation attempts: `super_admin: true`, a foreign role without
  `users: "write"`, an unreadable agent id, omitted `scope_mode`, editing a
  super-admin key.
- Backend typecheck stays at exactly 8 known errors.
- Manual: as a non-super-admin with `api: "write"`, create an agents key and
  a role key, call an agent with each, edit and delete them.
