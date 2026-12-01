/**
 * End-to-end check of the companion boundary against a RUNNING backend.
 * Sends real GraphQL requests with the x-exulu-companion header and stops at
 * the first deviation (exit 1). Never prints the key or a JWT.
 *
 * Needs (secrets in environment variables, see --help): an external user's
 * JWT, the backend's EXULU_COMPANION_KEY, a context
 * with RBAC, one row the external user is granted (read + write) and one row
 * it is not. See docs/companion-server.md.
 *
 *   npx tsx scripts/check-companion-boundary.ts --help
 */
import { parseArgs } from "node:util";

const HEADER = "x-exulu-companion";
const NIL_ID = "00000000-0000-0000-0000-000000000000";

const USAGE = `Usage: npx tsx scripts/check-companion-boundary.ts [flags]

Required:
  --backend <url>        Backend base URL, e.g. http://localhost:9001
  --context <id>         Context id (table <id>_items; RBAC must be on)
  --granted-id <uuid>    A row of that context the external user may read AND write
  --ungranted-id <uuid>  A row it has no rbac grant on

Optional:
  --public-id <uuid>     A row with rights_mode "public" and no grant (check 5;
                         SKIPPED without it)
  --field <name>         Harmless field read and written back in check 2 (default: name)
  --help                 This text

Secrets come from the environment, never from flags (flags end up in shell
history and process listings):
  COMPANION_CHECK_KEY        Required. The backend's EXULU_COMPANION_KEY
  COMPANION_CHECK_JWT        Required. JWT of an external (non-super-admin) account
  COMPANION_CHECK_ADMIN_JWT  Optional. JWT of a super admin (checks 0 and 4;
                             SKIPPED without it)

Check 2 writes the SAME value back, so the granted row is unchanged. Check 3
sends a CreateOne; if the boundary were broken that would create a row.
Exit code 0 only if no check failed (SKIPPED is not a failure).`;

type Args = {
  backend: string;
  jwt: string;
  key: string;
  context: string;
  grantedId: string;
  ungrantedId: string;
  adminJwt?: string;
  publicId?: string;
  field: string;
};

const parseCli = (): Args | null => {
  const { values } = parseArgs({
    options: {
      backend: { type: "string" },
      context: { type: "string" },
      "granted-id": { type: "string" },
      "ungranted-id": { type: "string" },
      "public-id": { type: "string" },
      field: { type: "string" },
      help: { type: "boolean" },
    },
    strict: true,
  });
  const required = ["backend", "context", "granted-id", "ungranted-id"] as const;
  const requiredEnv = ["COMPANION_CHECK_KEY", "COMPANION_CHECK_JWT"] as const;
  const missing = [
    ...required.filter((name) => !values[name]).map((name) => `--${name}`),
    ...requiredEnv.filter((name) => !process.env[name]),
  ];
  if (values.help || missing.length) {
    if (!values.help) console.error(`Missing: ${missing.join(", ")}\n`);
    console.log(USAGE);
    process.exitCode = values.help ? 0 : 2;
    return null;
  }
  return {
    backend: String(values.backend).replace(/\/+$/, ""),
    jwt: process.env.COMPANION_CHECK_JWT as string,
    key: process.env.COMPANION_CHECK_KEY as string,
    context: values.context as string,
    grantedId: values["granted-id"] as string,
    ungrantedId: values["ungranted-id"] as string,
    adminJwt: process.env.COMPANION_CHECK_ADMIN_JWT || undefined,
    publicId: values["public-id"],
    field: values.field ?? "name",
  };
};

type GqlResult = { status: number; data: any; errors: any[] };

class Fail extends Error {}

const run = async (args: Args) => {
  const table = `${args.context}_items`;

  const gql = async (
    jwt: string,
    key: string | null,
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<GqlResult> => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${jwt}`,
    };
    if (key !== null) headers[HEADER] = key;
    const res = await fetch(`${args.backend}/graphql`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
    let body: any = {};
    try {
      body = JSON.parse(text);
    } catch {
      // non-JSON body: treated as an error without data
    }
    return { status: res.status, data: body?.data ?? null, errors: body?.errors ?? [] };
  };

  const fail = (message: string): never => {
    throw new Fail(message);
  };
  const codeOf = (r: GqlResult) => r.errors[0]?.extensions?.code;
  const messageOf = (r: GqlResult) => String(r.errors[0]?.message ?? "");
  const expectForbidden = (label: string, r: GqlResult) => {
    if (codeOf(r) !== "FORBIDDEN" || r.status !== 403) {
      fail(`${label}: expected FORBIDDEN / HTTP 403, got HTTP ${r.status} code ${codeOf(r) ?? "none"}`);
    }
  };

  const byId = (jwt: string, key: string | null, id: string, extra = "") =>
    gql(jwt, key, `query($id: ID!) { ${table}ById(id: $id) { id ${extra} } }`, { id });

  const update = (jwt: string, key: string | null, id: string, input: string) =>
    gql(
      jwt,
      key,
      `mutation($id: ID!) { ${table}UpdateOneById(id: $id, input: ${input}) { item { id } } }`,
      { id },
    );

  const pageIds = async (jwt: string, key: string | null): Promise<Set<string>> => {
    const ids = new Set<string>();
    const limit = 100;
    for (let page = 1; page <= 50; page++) {
      const r = await gql(
        jwt,
        key,
        `query($limit: Int, $page: Int) { ${table}Pagination(limit: $limit, page: $page) { items { id } } }`,
        { limit, page },
      );
      if (r.errors.length) fail(`pagination failed: ${messageOf(r)}`);
      const items: { id: string }[] = r.data?.[`${table}Pagination`]?.items ?? [];
      for (const item of items) ids.add(item.id);
      if (items.length < limit) break;
    }
    return ids;
  };

  const ok = (n: number, text: string) => console.log(`OK   ${n}. ${text}`);
  const skipped = (n: number, text: string) => console.log(`SKIPPED ${n}. ${text}`);

  // 0. The ungranted id must exist, or "absent" and "update fails" pass vacuously.
  if (args.adminJwt) {
    const exists = await byId(args.adminJwt, null, args.ungrantedId);
    if (exists.errors.length || exists.data?.[`${table}ById`]?.id !== args.ungrantedId) {
      fail(`0: --ungranted-id does not exist (read without the header as super admin found nothing)`);
    }
    ok(0, "ungranted row exists (read without the header as super admin)");
  } else {
    skipped(0, "ungranted row existence (no COMPANION_CHECK_ADMIN_JWT); a mistyped id would pass checks 1 and 2 vacuously");
  }

  // 1. Reads: granted row visible, ungranted row absent.
  const granted = await byId(args.jwt, args.key, args.grantedId);
  if (granted.errors.length || granted.data?.[`${table}ById`]?.id !== args.grantedId) {
    fail(`1: granted row not readable by id (${messageOf(granted) || "no item"})`);
  }
  const ungranted = await byId(args.jwt, args.key, args.ungrantedId);
  if (ungranted.data?.[`${table}ById`]?.id) fail("1: ungranted row was readable by id");
  const ids = await pageIds(args.jwt, args.key);
  if (!ids.has(args.grantedId)) fail("1: granted row missing from pagination");
  if (ids.has(args.ungrantedId)) fail("1: ungranted row present in pagination");
  ok(1, "granted row readable by id and in pagination; ungranted row absent from both");

  // 2. Writes.
  const before = await byId(args.jwt, args.key, args.grantedId, args.field);
  const current = before.data?.[`${table}ById`]?.[args.field];
  if (before.errors.length || typeof current !== "string") {
    fail(`2: --field "${args.field}" must be a text field with a value on the granted row`);
  }
  const same = await update(args.jwt, args.key, args.grantedId, `{ ${args.field}: ${JSON.stringify(current)} }`);
  if (same.errors.length || same.data?.[`${table}UpdateOneById`]?.item?.id !== args.grantedId) {
    fail(`2: update of granted row failed (${messageOf(same)})`);
  }
  const other = await update(args.jwt, args.key, args.ungrantedId, `{ ${args.field}: "boundary-check" }`);
  if (
    !other.errors.length ||
    other.data?.[`${table}UpdateOneById`]?.item ||
    !messageOf(other).includes("Insufficient permissions to edit this record")
  ) {
    fail(
      `2: update of the ungranted row was not refused for lack of a write grant (${messageOf(other) || "no error"})`,
    );
  }
  const rights = await update(args.jwt, args.key, args.grantedId, `{ rights_mode: "public" }`);
  if (
    !rights.errors.length ||
    !messageOf(rights).includes("Access rights of a row cannot be changed through the companion server.")
  ) {
    fail(`2: update with rights_mode was not refused as expected (${messageOf(rights) || "no error"})`);
  }
  ok(2, "update of granted row succeeds (value unchanged); ungranted and rights_mode updates fail");

  // 3. Everything outside the allowlist is FORBIDDEN.
  const forbidden: [string, string][] = [
    ["CreateOne", `mutation { ${table}CreateOne(input: { ${args.field}: "boundary-check" }) { item { id } } }`],
    [
      "CreateOne upsert",
      `mutation { ${table}CreateOne(upsert: true, input: { ${args.field}: "boundary-check" }) { item { id } } }`,
    ],
    ["RemoveOneById", `mutation { ${table}RemoveOneById(id: "${NIL_ID}") { id } }`],
    ["usersPagination", `query { usersPagination(limit: 1) { items { id } } }`],
    ["agentsPagination", `query { agentsPagination(limit: 1) { items { id } } }`],
    ["shared_artifactsPagination", `query { shared_artifactsPagination(limit: 1) { items { id } } }`],
    ["introspection", `{ __schema { queryType { name } } }`],
  ];
  for (const [label, query] of forbidden) {
    expectForbidden(`3 ${label}`, await gql(args.jwt, args.key, query));
  }
  ok(3, "CreateOne (+upsert), RemoveOneById, users/agents/shared_artifacts pagination, introspection: FORBIDDEN");

  // 4. Key and account are checked before any operation runs: HTTP 403 with
  // the refusal message.
  const refused = (r: GqlResult, phrase: string) =>
    !r.data && r.status === 403 && r.errors.some((e) => String(e.message).includes(phrase));
  const wrong = await byId(args.jwt, `${args.key}x`, args.grantedId);
  if (!refused(wrong, "Companion key rejected")) {
    fail(`4: wrong key was not refused (HTTP ${wrong.status}, ${messageOf(wrong) || "no error"})`);
  }
  ok(4, "wrong key refused with HTTP 403");
  if (args.adminJwt) {
    const admin = await byId(args.adminJwt, args.key, args.grantedId);
    if (!refused(admin, "cannot be used through the companion server")) {
      fail(`4: super admin with the right key was not refused (HTTP ${admin.status}, ${messageOf(admin) || "no error"})`);
    }
    ok(4, "super admin with the right key refused with HTTP 403");
  } else {
    skipped(4, "super admin case (no COMPANION_CHECK_ADMIN_JWT)");
  }

  // 5. Without the header nothing changes: a public row is still readable.
  if (args.publicId) {
    const open = await byId(args.jwt, null, args.publicId);
    if (open.errors.length || open.data?.[`${table}ById`]?.id !== args.publicId) {
      fail(`5: public row not readable without the header (${messageOf(open) || "no item"})`);
    }
    const viaCompanion = await byId(args.jwt, args.key, args.publicId);
    if (viaCompanion.data?.[`${table}ById`]?.id) fail("5: public row was readable through the companion");
    ok(5, "without the header the public row is readable; through the companion it is not");
  } else {
    skipped(5, "public row without header (no --public-id)");
  }
};

const args = parseCli();
if (args) {
  run(args).then(
    () => console.log("Companion boundary: all checks passed."),
    (error) => {
      console.error(`FAIL ${error instanceof Fail ? error.message : `unexpected: ${error?.message ?? error}`}`);
      process.exit(1);
    },
  );
}
