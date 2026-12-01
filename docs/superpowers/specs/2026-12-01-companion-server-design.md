# Companion server: shared artifacts for users outside the customer network — Design

**Date:** 2026-12-01
**Status:** approved by Daniel Claessen 2026-12-01, including the calls in §14
**Repos:** `exulu/backend` (external boundary, share flag, status endpoint), `exulu/frontend`
(host routing, share dialog, users tab, status page), new `exulu/companion` (the image)
**Related specs:** `2026-10-27-rbac-retrieval-hardening-design.md`

## 1. Context & intent

Metzler & Vater run their IMP inside a VPN. They built market cockpits for Porsche as shared
artifacts (`/artifacts/sea-cockpit-<market>`): an HTML page that signs in through the
identity handshake and then reads and updates context items over `/graphql`. Porsche's
market staff are not on that VPN, so they cannot open the cockpits. Opening the whole IMP
to the internet is not an option.

This will recur with other customers. The design therefore adds a platform feature, not a
one-off: a **companion server**, a small public host that makes selected artifacts reachable
from outside and nothing else, with a setup and an admin view that a customer's DevOps can
follow without us.

The design reuses what exists (external accounts, teams, row rights, regular-mode shares,
host routing) and adds one boundary for companion traffic, one image and three pieces of UI.

## 2. Goals, non-goals, anti-goals

**Goals**

- An external user opens `https://<companion-host>/artifacts/<name>`, signs in with email
  and password, and the artifact works: it reads and updates the rows granted to that user.
- From outside, only artifacts explicitly released for external access exist. Everything
  else on the instance returns 404.
- An admin can see in the UI whether a companion server is connected, how to set one up if
  not, which artifacts are released, and the external URL of each.
- Setting it up for a new customer is: set environment variables, run one deploy script on a
  public server, restart.

**Non-goals (this version)**

- Field-level rights. An external user can change any field of a row they may write.
- Calling tools (`/tools/:id`) through the companion.
- Public or password shares through the companion. External access requires a login.
- The agent panel for external viewers.
- More than one companion server per instance, more than one team per user.
- Self-registration. Accounts are created by an admin.

**Anti-goals** (the feature has failed if any of these is true, even if it works)

- An internal account can be used through the companion host. That would be the IMP opened
  to the internet under another name.
- An external account can read or change anything that was not explicitly granted to it or
  its team, through any route the companion forwards.
- The list of what is reachable from outside lives somewhere an admin cannot see it.

## 3. Approaches considered

1. **Managed tunnel (e.g. Cloudflare Tunnel) with path rules.** Almost no development, no
   inbound port. Rejected: customer content passes decrypted through a third party, and it is
   operations knowledge per customer rather than a platform feature.
2. **Own companion server with a fixed path list (chosen).** One image, configured by
   environment variables, same for every customer; what is open is visible in one place.
3. **Separate public instance with data replication.** Strongest isolation, by far the most
   work (two-way sync, conflicts). Rejected.

For data access through the companion, three variants were discussed:

- *Tools only* (`/tools/:id`): narrow by construction, but every artifact would have to be
  rewritten for external use. Rejected as too expensive for a platform feature.
- *Artifact-bound tokens with a per-share scope* (contexts, actions, row filter, field list):
  precise, but a second rights system to build and administer. Rejected as too complex.
- *Existing row rights plus a boundary for companion traffic (chosen).* See §4.

## 4. The external boundary (backend)

Today "authenticated" is the main gate for context items: `rights_mode: public` rows are
readable and writable by any signed-in user, tables without RBAC are not filtered, and
`<ctx>_itemsCreateOne` runs no access check at all (with `upsert: true` it merges into an
existing row without `validateWriteAccess`). The GraphQL schema also carries roughly sixty
hand-written resolvers (contexts, tools, jobs, workflows, vector search, memory, …) and
unfiltered core tables.

Existing external accounts rely on parts of this: the public guest chat creates and reads its
own `agent_sessions` over `/graphql`, and the retrieval rollout in
`2026-10-27-rbac-retrieval-hardening-design.md` grants rows to the `external` role. A rule that
changed the rights of every external account everywhere would break those flows.

**The boundary therefore applies to requests that arrive through the companion**, identified
by the header `x-exulu-companion: <key>` that the companion adds to everything it forwards
(a request with an invalid key is refused outright). For such a request (author's call, see
§14):

1. **Only external accounts.** A user for whom `isExternalUser` is false gets 403. This
   enforces the first anti-goal.
2. **Default-deny operation allowlist.** Only these GraphQL operations are executed, and only
   on context-item tables: `<ctx>_itemsPagination`, `<ctx>_itemById` (the generated by-id
   read) and `<ctx>_itemsUpdateOneById`. Every other query or mutation, generated or
   hand-written, on any table, is refused before it resolves. Create (including `upsert`),
   remove, copy, vector search, and all core tables are outside the list. Introspection is
   refused.
3. **Only explicit grants count.** On the allowed operations, a row is readable only with an
   rbac grant for the user, the user's team or the user's role, and writable only with a
   `write` grant. `rights_mode: public`, `created_by` and "table has no RBAC" do not give
   access. This touches `applyAccessControl` (`src/graphql/utilities/access-control.ts`),
   `validateWriteAccess` (`src/graphql/mutations/index.ts`) and
   `check-item-write-access.ts`, each behind the same "via companion" condition.
4. **Rights fields are not writable.** `rights_mode`, `RBAC` and `created_by` are stripped
   from (or cause refusal of) an update. Without this, a user with a `write` grant could hand
   their row to another team or make it public. This is the only field restriction; all other
   fields stay writable (see non-goals).

Requests that do not come through the companion behave exactly as today. Guest chat and
role-based retrieval are untouched.

**What this deliberately leaves alone.** The lax defaults above remain for direct backend
access. On an instance whose backend is also reachable from the internet (guest agents on
`EXULU_PUBLIC_HOST`), an external user could take their token to that address and get today's
behaviour, as any self-registered guest already can. That is an existing exposure, not one
this feature adds, and it is not reachable at customers whose backend sits behind a VPN. It
is recorded in §12 as a separate decision.

**Required test.** An integration test signs in as an external user in a team with one
granted row and proves, through the companion header: the granted row is readable and
updatable; `rights_mode` / `RBAC` / `created_by` cannot be changed; no other row of any
registered context is returned; every operation outside the allowlist is refused (the test
enumerates the schema's root fields, so a newly added resolver fails the test until it is
classified); a non-external user is refused; a wrong key is refused. This test is part of the
feature, not optional.

Two details of the existing code the feature depends on:

- `checkRecordAccess` compares the granted right with the requested one exactly, so a
  `write` grant does not satisfy a `read` check. A share must be granted with `read`. The SQL
  filter in `applyAccessControl` does not look at the right, so a `write`-only grant on a row
  does return it for reads (confirmed in code).
- Teams, roles and the rbac table exist only with the `rbac` licence. External release
  requires it; the UI says so when it is missing.

## 5. Accounts and grants

- An external user is a row in `users` with `type: "external"`, role `external`, and exactly
  one team (`users.team`). The team is the unit of granting: one team per customer group,
  e.g. "Porsche PCH".
- A share is released to teams (`rights_mode: "teams"`, right `read`). Context rows are
  granted to the same team (`write` where the artifact updates them).
- Adding a person is: create the account, put it in the team. No row is touched.
- Login is email and password through the normal Credentials provider, which already accepts
  verified external rows. Admin-created external accounts are created as verified, and always
  get a password, also on instances whose own login is SSO or OTP.
- Passwords (author's call, see §14): the admin sets an initial password when creating the
  account and passes it on; a reset is the existing admin reset-password dialog. There is no
  invitation mail and no self-service reset in this version: the platform has no set-password
  link today, and building one is a flow of its own.
- External accounts are one population. A guest who self-registered for a public agent is
  also `type: "external"` with role `external` (team `external`). Such a guest can sign in on
  the companion host and sees nothing, because nothing is granted to them; a companion user
  can use guest agents where an instance offers them. No attribute separates the two. Never
  grant a share or a row to the team `external`; the share dialog refuses it for external
  release.

## 6. Routing: what the companion host serves

The frontend already has host routing (`proxy.ts`, `lib/host-routing.ts`): on
`EXULU_PUBLIC_HOST` it serves only `/public/*` and returns 404 for the rest. The companion
host is a third host class in the same mechanism.

`EXULU_COMPANION_HOST` set → on that hostname the frontend serves only:

| Path | Purpose |
|---|---|
| `/artifacts/<name>` and its `identity` / `content` sub-routes | only if the share has `external_access = true` and `auth_mode = "regular"`; otherwise 404 |
| `/login` | sign-in with email and password only; rejects non-external accounts with a neutral "sign-in failed" |
| `/api/auth/*` | NextAuth |
| static asset roots | as on the public host |

Everything else is 404, including `/public/*` and the application shell.

On the companion host the identity route returns `backendOrigin` = the companion origin
instead of `process.env.BACKEND`, so the artifact sends `/graphql` to the companion.

The token handed to the artifact stays the NextAuth session JWT. It is long-lived (365 days)
and is an ordinary session token; through the companion it can do only what §4 allows. Shortening it for external sessions is left open (§10).

The share URL shown in the UI is `https://<EXULU_COMPANION_HOST>/artifacts/<name>`, not
`window.location.origin`.

## 7. The companion image

A stateless container on a public server. It terminates TLS and forwards a fixed list:

| Incoming | Forwarded to | Notes |
|---|---|---|
| paths of §6 | frontend | |
| `POST /graphql` | backend | adds `x-exulu-companion`; body size limit; no GET, no websocket |
| `GET /_companion/health` | answered locally | see §8 |
| anything else | 404 | |

The list is code in the image, not configuration. Which artifacts are released is decided
by the IMP (the frontend's 404), so the companion has nothing to keep in sync.

Configuration, all environment variables: the public hostname, the companion key, and the
tunnel settings. No database, no state.

**Connection.** The IMP side dials out to the companion; the customer opens no inbound
port. This is done by a tunnel client running as a sidecar container next to the IMP (in the
compose file), not by code in the backend: the backend has no tunnel or websocket-client
infrastructure today, and none is needed. The companion image contains the tunnel server
and the reverse proxy. Which tunnel (WireGuard, frp, chisel, ssh) is left to the builder;
requirements: outbound-only from the IMP side, authenticated with the companion key or a
key derived from it, reconnects on its own, one process per side.

**Deploy.** A script in the companion repo takes hostname and key, installs the container on
a fresh server and prints the environment variables for the IMP side. The image is published
in the same registry and with the same access as the frontend image
(`ghcr.io/qventu/…`). TLS: automatic ACME by default; two optional variables point to a
certificate and key for customers who bring their own.

Naming: the UI calls it "Companion server". Environment variables use the prefix
`EXULU_COMPANION_` (`_HOST`, `_KEY`). The existing `COMPANION_S3_*` variables belong to the
Uppy upload companion and are unrelated; the documentation says so in one line.

## 8. Status

`GET /companion/status` on the backend (super admin only) returns one of:

- `not_configured` — `EXULU_COMPANION_HOST` or `_KEY` missing;
- `unreachable` — the public host does not answer;
- `no_tunnel` — the companion answers but cannot reach the IMP through the tunnel;
- `connected` — with companion version and the time of the check.

The backend determines this by calling `https://<host>/_companion/health` with the key. The
companion answers only after it has itself fetched the IMP's `/config` through the tunnel. So
"connected" is a measured round trip through the public address and back, not a flag.
Results are cached for about 30 seconds.

## 9. User interface (frontend)

**Companion server page** — new route in the `administration` nav group, super admin only
(`guardRoute`), next to Configuration.

```
┌ Not set up ─────────────────────────────────────────────────────┐
│ A companion server makes selected artifacts reachable outside   │
│ your network. Nothing else on this instance becomes visible.    │
│ 1. Run on a public server:   ./deploy.sh <hostname>     [Copy]  │
│ 2. Set on this instance:     EXULU_COMPANION_HOST=…             │
│                              EXULU_COMPANION_KEY=…      [Copy]  │
│ 3. Restart, then            [ Check connection ]                │
└─────────────────────────────────────────────────────────────────┘

┌ ● Connected · cockpit.customer.com · checked 09:14 · v1.0 ──────┐
│ Released externally (2)                                         │
│ sea-cockpit-pch   Team Porsche PCH (4 users)   [Copy URL] [Off] │
│ sea-cockpit-pd    Team Porsche PD  (2 users)   [Copy URL] [Off] │
│ Only what is in this list is reachable from outside.            │
└─────────────────────────────────────────────────────────────────┘
```

The page is read-only apart from "Off". It never shows or stores the key; configuration is
environment variables (as with `EXULU_PUBLIC_HOST`). `unreachable` and `no_tunnel` each show
one sentence on what to check.

**Share dialogs** (`share-artifact-dialog.tsx`, `sharing-form.tsx`) — for `regular` shares
a switch "Release externally via companion server". On: shows the external URL with copy,
and requires at least one team in the RBAC control. Disabled with a link to the companion
page when the status is not `connected`; hidden for public and password shares. Only a
super admin can switch it (shares are already `apiWrites: "super_admin"`).

**Users → new tab "External"** (`access-surface.tsx`, next to Users · Roles · Teams).
Lists accounts with `type: "external"`: email, team, artifacts released to that team, last
login. "Add external user" lives only here, always sets type and role `external`, and requires a
team and an initial password. The tab lists every `type: "external"` account, including
self-registered guests (team `external`). The existing Users tab excludes external accounts from now on, so the two
never mix. Requested by Daniel on 2026-12-01.

## 10. Data changes

- `shared_artifacts.external_access` boolean, default false. Settable through
  `PATCH /shared-artifacts/:name` and the create route; returned by `/settings`; **not**
  returned by the public `/meta`. A dedicated internal check lets the frontend decide the 404.
- No other schema change. No new table.

## 11. Left to the builder

- Tunnel technology and the companion's proxy (requirements in §7).
- How the frontend learns `external_access` for the 404 decision (extend an authenticated
  call or add a small internal endpoint), without exposing it on `/meta`.
- Exact layout and wording of the three UI pieces; follow the existing admin pages.
- Whether NextAuth needs anything for a third hostname; follow what `EXULU_PUBLIC_HOST`
  already does for guest login.

## 12. Open, not blocking

- **Lax defaults for external accounts on direct backend access** (§4): `public` rows, tables
  without RBAC and unchecked create/upsert. Closing this for all external accounts needs an
  enumerated list of what guest chat and role-based retrieval depend on. Worth its own design
  for instances that expose the backend publicly.
- Invitation mail and self-service password reset for external users.
- Shorter-lived tokens for external sessions.
- Rate limiting on the companion's `/login` and `/graphql` beyond the existing external
  per-user limit.
- Tools through the companion, for cases where a rule must hold on the server (for example
  "an approval records the signed-in user"). Until then such fields are writable by the
  external user like any other.

## 13. First use: Porsche market cockpits (separate work in `mevakipi`)

Not part of this design, listed so the platform work is tested against a real case: one team
per market; `sea_variations` rows granted `write` to their market's team by the agent on
creation and by a one-off script for existing rows; `sea_campaigns` rows granted `read` to
all market teams; the market view stops creating `sea_agent_memory` rows (external users
cannot create), M&V takes changes into the memory from the master cockpit instead.

## 14. Calls made by the author, confirmed 2026-12-01

Daniel agreed the direction (companion with a fixed path list, existing accounts / teams /
row rights, external users tab). These points were settled while writing; he confirmed them with the
document:

1. The boundary applies only to requests through the companion, with a default-deny
   operation allowlist (§4), instead of changing the rights of all external accounts.
2. Initial password set by the admin; no invitation mail, no self-service reset (§5).
3. Rights fields are blocked on update for companion requests (§4).
4. One population of external accounts; no separation from self-registered guests (§5).
5. Configuration through environment variables, the admin page is read-only (§9).
6. Image in the frontend's registry; automatic ACME with optional own certificate (§7).
7. Environment prefix `EXULU_COMPANION_` despite the unrelated `COMPANION_S3_*` (§7).
