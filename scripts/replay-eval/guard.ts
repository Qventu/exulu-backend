// Safety rails for the replay harness. Fixtures hold customer content, so they are only
// ever written outside every repository; the database is only ever read, through a
// session that Postgres itself keeps read-only.
import fs from "node:fs";
import path from "node:path";

export type PgConfig = {
    host: string;
    port: number;
    user: string;
    database: string;
    /** May be empty: one instance authenticates through a local IAM proxy. */
    password: string;
    /** libpq startup options: every transaction read-only, every statement bounded. */
    options: string;
};

/** Upper bound for one extraction query (spec: queries are bounded). */
export const STATEMENT_TIMEOUT_MS = 60_000;

/** The deepest existing ancestor of `p`, resolved through symlinks, plus the part below it. */
function realpathOfExistingPart(p: string): string {
    const missing: string[] = [];
    let current = p;
    while (!fs.existsSync(current)) {
        const parent = path.dirname(current);
        if (parent === current) break;
        missing.unshift(path.basename(current));
        current = parent;
    }
    let real = current;
    try {
        real = fs.realpathSync(current);
    } catch {
        // Unreadable ancestor: compare the lexical path only.
    }
    return path.join(real, ...missing);
}

const isInside = (child: string, parent: string): boolean => {
    const rel = path.relative(parent, child);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * The directory fixtures are written to: REPLAY_FIXTURE_DIR, which must be absolute and lie
 * outside every given repository root (also after resolving symlinks), so customer content
 * cannot end up in a commit.
 */
export function resolveFixtureDir(env: NodeJS.ProcessEnv, repoRoots: string[]): string {
    const raw = env.REPLAY_FIXTURE_DIR?.trim();
    if (!raw) {
        throw new Error("REPLAY_FIXTURE_DIR is not set: name a directory outside every repository for the fixtures.");
    }
    if (!path.isAbsolute(raw)) {
        throw new Error(`REPLAY_FIXTURE_DIR must be an absolute path, got "${raw}".`);
    }
    const dir = path.resolve(raw);
    const realDir = realpathOfExistingPart(dir);
    for (const root of repoRoots) {
        const lexicalRoot = path.resolve(root);
        const realRoot = realpathOfExistingPart(lexicalRoot);
        if (isInside(dir, lexicalRoot) || isInside(realDir, realRoot) || isInside(dir, realRoot) || isInside(realDir, lexicalRoot)) {
            throw new Error(`REPLAY_FIXTURE_DIR must lie outside the repository ${lexicalRoot}: fixtures hold customer content.`);
        }
    }
    return dir;
}

const REQUIRED = ["REPLAY_PG_HOST", "REPLAY_PG_PORT", "REPLAY_PG_USER", "REPLAY_PG_DATABASE"] as const;

/**
 * Connection settings for the extraction, read only from REPLAY_PG_* (never from .env or the
 * platform's POSTGRES_* variables). REPLAY_PG_PASSWORD is optional and may be empty.
 */
export function readOnlyPgConfig(env: NodeJS.ProcessEnv): PgConfig {
    const missing = REQUIRED.filter((key) => !env[key]?.trim());
    if (missing.length > 0) {
        throw new Error(`Missing ${missing.join(", ")}: the replay extraction reads its connection only from REPLAY_PG_*.`);
    }
    const port = Number(env.REPLAY_PG_PORT);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`REPLAY_PG_PORT must be a port number, got "${env.REPLAY_PG_PORT}".`);
    }
    return {
        host: env.REPLAY_PG_HOST!.trim(),
        port,
        user: env.REPLAY_PG_USER!.trim(),
        database: env.REPLAY_PG_DATABASE!.trim(),
        password: env.REPLAY_PG_PASSWORD ?? "",
        options: `-c default_transaction_read_only=on -c statement_timeout=${STATEMENT_TIMEOUT_MS}`,
    };
}
