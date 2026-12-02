# Companion server

A public companion server forwards selected requests into this backend. The
backend treats those requests as a separate, much narrower kind of access. This
page describes what the code does today.

## Configuration

| Variable | Meaning |
|---|---|
| `EXULU_COMPANION_KEY` | Shared secret. The companion sends it in the header; the backend compares it in constant time. Never returned or logged. |
| `EXULU_COMPANION_HOST` | Bare hostname (optionally `:port`) of the companion server. Used only for the status check. |

Both must be set for the status endpoint to report anything. A malformed
`EXULU_COMPANION_HOST` (anything other than a bare hostname with an optional
port, so no scheme, path or userinfo) is also reported as `not_configured`.
`COMPANION_S3_*`
is unrelated (Uppy uploads) and not part of this feature.

## The header

`x-exulu-companion: <EXULU_COMPANION_KEY>`

- No header: the request behaves exactly as before.
- Header present and equal to the key: the request is a companion request.
- Header empty, repeated, wrong, or no key configured: the request is refused
  while the GraphQL context is created, with "Companion key rejected.", GraphQL
  code `FORBIDDEN` and HTTP 403.

A valid key alone is not enough. Only external accounts (role `external`) are
admitted, and super admins are refused even if their role is external ("This
account cannot be used through the companion server.", also `FORBIDDEN` /
HTTP 403). Both refusals are `GraphQLError`s thrown from the context function;
Apollo passes those through unchanged and takes the status from
`extensions.http`.

## Allowed operations

On context-item tables only (`<context>_items`), plus the root `__typename`:

- `<context>_itemsPagination`
- `<context>_itemsById`
- `<context>_itemsUpdateOneById`

Everything else is refused with GraphQL code `FORBIDDEN` and HTTP 403: create,
upsert, remove, copy, every other table (users, agents, shared artifacts, ...),
and introspection. Aliases and fragments do not get around this; the real root
field names are checked.

## Only explicit grants

For a companion request, `rights_mode: public`, `created_by`, `private`, a super
admin flag and "table has no RBAC" give nothing. A table without RBAC returns
no rows. What counts:

- **Reading** needs both an `rbac` row for the user, the user's role or the
  user's team, and the row's `rights_mode` set to the matching mode (`users`,
  `roles` or `teams`). The read filter does not look at the `rights` column of
  the grant.
- **Updating** follows the same rule plus `rights: "write"`: the row's
  `rights_mode` must name the kind of the grant (a User grant counts only for
  `users`, a Role grant only for `roles`, a Team grant only for `teams`), and
  that grant must have `rights: "write"` (`hasCompanionWriteGrant` in
  `src/exulu/companion/write-grant.ts`). Without one it fails with
  "Insufficient permissions to edit this record".

`rbac` rows survive a change of `rights_mode` (they are replaced only when an
update carries `RBAC`). A grant whose kind the current `rights_mode` does not
name is stale: a row switched to `private` or `public` is neither readable nor
writable through the companion, whatever grants are still stored for it.

So a row the companion may read and edit needs `rights_mode` set to the matching
mode and a grant of that kind with `rights: "write"`.

**Role grants reach every external account.** Every account admitted through
the companion has the role `external`, including self-registered guests. A row
granted to the role `external` (`rights_mode: "roles"`) is therefore readable by
every external account through the companion, and with `rights: "write"`
writable by every one of them. For release to specific external people, grant
a team (`rights_mode: "teams"`), as for shares.

An update that contains `rights_mode`, `RBAC`, `created_by` or `id` is refused
with "Access rights of a row cannot be changed through the companion server." It
is not silently stripped. An update with `generateEmbeddings: true` is refused
with "Embedding generation cannot be requested through the companion server."
Both refusals happen before anything is written. An accepted update may still
run the context's `onUpdate` processors, as any other update does.

The `RBAC` field of a row resolves to `null` for a companion request: who else a
row is shared with is not visible through the companion.

## Shared artifacts

A share has an `external_access` flag (default `false`).

- Only a super admin can turn it on (create with `true`, or a PATCH from
  not-true to `true`). Anyone else gets 403 "Only a super admin can release an
  artifact externally." Turning it off stays possible for whoever may manage
  the share (its creator or a super admin).
- Whenever the RESULTING state of a create or PATCH has `external_access: true`,
  the share must be:
  - a `regular` (login) share, otherwise 400 "External release requires a
    login share.";
  - `rights_mode: "teams"` with at least one team granted, otherwise 400
    "External release requires the share to be granted to at least one team.";
  - without the team named `external` (any case), otherwise 400 (that team
    holds self-registered guests).
- This is checked on every PATCH of a released share, also one that only
  changes `rights_mode` or the rbac lists: a released share PATCHed to
  `rights_mode: "public"` or to an empty team list is refused. A PATCH that
  moves a share away from `auth_mode: "regular"` or from team scoping must send
  `external_access: false` in the same request. Frontend builders: include it.

`GET /shared-artifacts/:name/external` tells the companion whether a share is
released. It needs a valid companion key and no user. It answers `204` only for
an unexpired, `regular`, released share whose stored `rights_mode` is `teams`,
with at least one Team grant and none of those teams named `external`
(case-insensitive, trimmed). The generic GraphQL mutations on `shared_artifacts`
do not enforce that rule, so it is re-checked on every read. Every other case
answers `404`, including a missing or wrong key or a failed lookup.

## Status endpoints

Both require a super admin; neither returns the key.

- `GET /companion/status` (add `?refresh=1` to skip the 30 s cache) returns one of
  `{state: "not_configured"}`,
  `{state: "unreachable", host, checkedAt}`,
  `{state: "no_tunnel", host, version, checkedAt}`,
  `{state: "connected", host, version, checkedAt}`.
- `GET /companion/released` returns
  `{items: [{name, teams: [{id, name, users}]}]}`: released shares, the teams
  granted on them and how many external users each team has.

### Health contract

The backend calls `GET https://<EXULU_COMPANION_HOST>/_companion/health` with the
companion header (5 s timeout, no redirects). The companion answers `200` with
`{"version": string, "upstream": boolean}`. `upstream: true` means its tunnel to
this backend is up. Anything else counts as `unreachable`.

## Proving the boundary

`scripts/check-companion-boundary.ts` sends real requests to a running backend
and stops at the first deviation. It prints `OK`, `SKIPPED` or `FAIL` per check
and never prints the key or a JWT.

Set up first: an external user with a JWT, a context with RBAC, one row granted
to that user (`rights_mode` set to the matching mode, grant with `rights: "write"`), one row not granted, optionally one `public` row
without a grant and a super admin JWT.

The key and the JWTs are read from environment variables, not flags, so they
do not end up in shell history or process listings:

```bash
COMPANION_CHECK_KEY="$EXULU_COMPANION_KEY" \
COMPANION_CHECK_JWT="$EXTERNAL_JWT" \
COMPANION_CHECK_ADMIN_JWT="$ADMIN_JWT" \
npx tsx scripts/check-companion-boundary.ts \
  --backend http://localhost:9001 \
  --context <context-id> --granted-id <uuid> --ungranted-id <uuid> \
  --public-id <uuid> [--field name]
```

`COMPANION_CHECK_ADMIN_JWT` is optional (checks 0 and 4 are SKIPPED without
it). Check 4 requires HTTP 403 and the refusal message.

Check 2 writes the same value back, so the granted row is unchanged. Check 3
sends a create; if the boundary were broken it would create a row.

Status of this script: written and type-checked; **not yet run** against a
backend. Paste its output into the PR once it has been.

## Manual checks before release

Not covered by any test that ran without a server:

1. A PATCH of a share with `external_access: true` to `auth_mode: "public"`
   returns 400 "External release requires a login share."
2. On a database that already has `shared_artifacts`, a restart adds the
   `external_access` column (`addMissingFields` in `src/postgres/init-exulu-db.ts`).
