// Runbook: after upgrading to the release that adds the role right `inference`,
// switch Inference on for the existing roles and list the Platform API keys
// that have no role, so an operator can assign roles by hand.
//
// Usage: npm run runbook:inference                 (dry run, writes nothing)
//        npm run runbook:inference -- --apply      (grants Inference)
//        add --include-external to also grant the role named "external"
//
// Only the roles table is ever written. The users table is only read.
import type { Knex } from "knex";

export type RunbookOptions = { apply: boolean; includeExternal: boolean };

export type RunbookReport = {
  target: { host: string; port: string; database: string };
  rolesToGrant: { id: string; name: string }[];
  rolesAlreadyGranted: { id: string; name: string }[];
  rolesSkipped: { id: string; name: string }[];
  keysWithoutRole: {
    id: number | string;
    name: string;
    team: string | null;
    project: string | null;
    last_used: Date | null;
  }[];
  applied: boolean;
};

export function parseArgs(argv: string[]): RunbookOptions {
  const options: RunbookOptions = { apply: false, includeExternal: false };
  for (const arg of argv) {
    if (arg === "--apply") options.apply = true;
    else if (arg === "--include-external") options.includeExternal = true;
    else throw new Error(`Unknown argument: ${arg}. Supported: --apply, --include-external`);
  }
  return options;
}

export async function runRunbook(
  db: Knex,
  target: RunbookReport["target"],
  options: RunbookOptions,
): Promise<RunbookReport> {
  if (!(await db.schema.hasColumn("roles", "inference"))) {
    throw new Error(
      "The roles table has no inference column. Upgrade the backend and run initdb first.",
    );
  }

  const roles: { id: string; name: string; inference: boolean | null }[] = await db("roles").select(
    "id",
    "name",
    "inference",
  );

  const rolesToGrant: RunbookReport["rolesToGrant"] = [];
  const rolesAlreadyGranted: RunbookReport["rolesAlreadyGranted"] = [];
  const rolesSkipped: RunbookReport["rolesSkipped"] = [];
  for (const role of roles) {
    const entry = { id: role.id, name: role.name };
    if (role.name === "external" && !options.includeExternal) rolesSkipped.push(entry);
    else if (role.inference === true) rolesAlreadyGranted.push(entry);
    else rolesToGrant.push(entry);
  }

  const roleIds = new Set(roles.map((r) => String(r.id)));
  const apiKeys: any[] = await db("users")
    .where({ type: "api" })
    .select("id", "firstname", "scope_mode", "role", "team", "project", "last_used");
  const keysWithoutRole: RunbookReport["keysWithoutRole"] = apiKeys
    .filter((k) => k.scope_mode == null || k.scope_mode === "admin")
    .filter((k) => k.role == null || !roleIds.has(String(k.role)))
    .map((k) => ({
      id: k.id,
      name: k.firstname ?? "",
      team: k.team ?? null,
      project: k.project ?? null,
      last_used: k.last_used ?? null,
    }));

  let applied = false;
  if (options.apply && rolesToGrant.length > 0) {
    await db("roles")
      .whereIn(
        "id",
        rolesToGrant.map((r) => r.id),
      )
      .update({ inference: true });
    applied = true;
  }

  return {
    target,
    rolesToGrant,
    rolesAlreadyGranted,
    rolesSkipped,
    keysWithoutRole,
    applied,
  };
}

function printReport(report: RunbookReport, options: RunbookOptions): void {
  const list = (title: string, rows: { id: string; name: string }[]) => {
    console.log(`\n${title} (${rows.length})`);
    for (const r of rows) console.log(`  - ${r.name} [${r.id}]`);
  };
  list(report.applied ? "Roles granted Inference" : "Roles to grant Inference", report.rolesToGrant);
  list("Roles already granted", report.rolesAlreadyGranted);
  list("Roles skipped (external)", report.rolesSkipped);
  console.log(`\nPlatform API keys without a role (${report.keysWithoutRole.length})`);
  if (report.keysWithoutRole.length > 0) {
    console.table(
      report.keysWithoutRole.map((k) => ({
        id: k.id,
        name: k.name,
        team: k.team,
        project: k.project,
        last_used: k.last_used ? new Date(k.last_used).toISOString() : null,
      })),
    );
  }
  console.log("");
  console.log(closingLine(report, options));
}

/** The report's last line. With no role to grant there is nothing to apply. */
export function closingLine(report: Pick<RunbookReport, "rolesToGrant">, options: RunbookOptions): string {
  const count = report.rolesToGrant.length;
  if (count === 0) return "Nothing to grant.";
  return options.apply
    ? `Granted Inference to ${count} role(s).`
    : `Run again with --apply to grant Inference to ${count} role(s).`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  (await import("dotenv")).config();
  const { getPostgresConnectionConfig } = await import("../src/postgres/client");
  const config = getPostgresConnectionConfig();
  const target = {
    host: config.host ?? "",
    port: String(config.port),
    database: config.database,
  };
  // Printed before any connection is opened.
  console.log(`Target: ${target.host}:${target.port}/${target.database}`);
  console.log(`Mode: ${options.apply ? "APPLY" : "DRY RUN, nothing is written"}`);
  // A plain connection: unlike the backend's shared client, this never
  // creates a database or an extension.
  const { default: Knex } = await import("knex");
  const db = Knex({ client: "pg", pool: { min: 0, max: 2 }, connection: config });
  try {
    printReport(await runRunbook(db, target, options), options);
  } finally {
    await db.destroy();
  }
}

if (process.argv[1] && process.argv[1].endsWith("grant-inference.ts")) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
