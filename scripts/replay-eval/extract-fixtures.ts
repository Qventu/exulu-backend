// Extracts replay fixtures from one instance's chat history, read-only.
// Usage: npx tsx scripts/replay-eval/extract-fixtures.ts --instance newlift --set retrieval [--limit 200]
//
// Connection: REPLAY_PG_HOST, REPLAY_PG_PORT, REPLAY_PG_USER, REPLAY_PG_DATABASE and optional
// REPLAY_PG_PASSWORD only (never .env / POSTGRES_*). The session is read-only at the Postgres
// level and every statement is bounded (guard.ts). Output: one JSON file per fixture under
// <REPLAY_FIXTURE_DIR>/<instance>/<set>/, a directory outside every repository. Fixtures hold
// customer content, so this script prints counts only, never content.
//
// The selection and cutting logic lives in fixture.ts (unit-tested); this file only queries,
// one statement at a time, and writes.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import knexFactory from "knex";
import { readOnlyPgConfig, resolveFixtureDir } from "./guard";
import {
    FIXTURE_SETS,
    cutFixture,
    fixtureFilePath,
    parseSessionRows,
    selectAssistantTurns,
    type Fixture,
    type FixtureSet,
    type StoredMessageRow,
} from "./fixture";

/** Messages a session needs before it can hold a turn of the set (user + assistant per turn). */
const MIN_MESSAGES: Record<FixtureSet, number> = { retrieval: 2, "multi-turn": 6, "late-turn": 14 };
/** Sessions read per wanted fixture: not every candidate session yields one. */
const SESSIONS_PER_FIXTURE = 3;
const MAX_MESSAGES_PER_SESSION = 500;

const arg = (name: string): string | undefined => {
    const inline = process.argv.find((a) => a.startsWith(`--${name}=`));
    if (inline !== undefined) return inline.slice(`--${name}=`.length);
    const i = process.argv.indexOf(`--${name}`);
    const value = i === -1 ? undefined : process.argv[i + 1];
    if (value !== undefined && value.startsWith("--")) throw new Error(`--${name} needs a value, got the flag "${value}"`);
    return value;
};

function parseArgs(): { instance: string; set: FixtureSet; limit: number } {
    const instance = arg("instance");
    if (!instance || !/^[A-Za-z0-9._-]+$/.test(instance)) throw new Error("--instance <name> is required (letters, digits, . _ -)");
    const set = arg("set") as FixtureSet | undefined;
    if (!set || !FIXTURE_SETS.includes(set)) throw new Error(`--set must be one of ${FIXTURE_SETS.join(", ")}`);
    const rawLimit = arg("limit") ?? "200";
    const limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit <= 0) throw new Error(`--limit must be a positive integer, got "${rawLimit}"`);
    return { instance, set, limit };
}

/** This checkout and, for a worktree, the main checkout: fixtures may land in neither. */
function repoRoots(): string[] {
    const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const roots = [here];
    try {
        const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: here, encoding: "utf8" }).trim();
        roots.push(path.dirname(commonDir));
    } catch {
        // Not a git checkout: the script's own tree is still refused.
    }
    return roots;
}

type SessionRow = { session: string; agent: string | null; feedback: number | string | null };

async function main() {
    const { instance, set, limit } = parseArgs();
    const fixtureDir = resolveFixtureDir(process.env, repoRoots());
    const pg = readOnlyPgConfig(process.env);
    const db = knexFactory({ client: "pg", connection: pg, pool: { min: 0, max: 1 } });

    const counts = { sessions: 0, written: 0, sessionsWithoutTurn: 0, sessionsWithoutAgent: 0 };
    try {
        const readOnly = await db.raw("SHOW default_transaction_read_only");
        if (readOnly.rows?.[0]?.default_transaction_read_only !== "on") {
            throw new Error("The database session is not read-only; refusing to continue.");
        }

        const searchFilter =
            set === "retrieval"
                ? `AND EXISTS (SELECT 1 FROM agent_messages m2 WHERE m2.session = s.id::text AND m2.content ILIKE '%context\\_search%')`
                : "";
        const feedbackFirst = set === "retrieval" ? `(fb.score IS NOT NULL) DESC,` : "";
        const sessions: SessionRow[] = (
            await db.raw(
                `SELECT s.id::text AS session, s.agent::text AS agent, fb.score AS feedback
                 FROM agent_sessions s
                 JOIN LATERAL (
                     SELECT count(*) AS n, max(m."createdAt") AS last_at
                     FROM agent_messages m WHERE m.session = s.id::text
                 ) msgs ON true
                 LEFT JOIN LATERAL (
                     SELECT min(f.score) AS score FROM feedback f WHERE f.session::text = s.id::text
                 ) fb ON true
                 WHERE msgs.n >= ? ${searchFilter}
                 ORDER BY ${feedbackFirst} msgs.last_at DESC, s.id
                 LIMIT ?`,
                [MIN_MESSAGES[set], limit * SESSIONS_PER_FIXTURE],
            )
        ).rows;

        const agents = new Map<string, Fixture["agent"] | null>();
        for (const session of sessions) {
            if (counts.written >= limit) break;
            counts.sessions += 1;
            if (!session.agent) {
                counts.sessionsWithoutAgent += 1;
                continue;
            }
            if (!agents.has(session.agent)) {
                const row = (await db.raw(`SELECT * FROM agents WHERE id::text = ? LIMIT 1`, [session.agent])).rows[0];
                agents.set(
                    session.agent,
                    row
                        ? {
                              id: String(row.id),
                              name: String(row.name ?? ""),
                              instructions: String(row.instructions ?? ""),
                              ...(row.response_language !== undefined ? { response_language: row.response_language } : {}),
                          }
                        : null,
                );
            }
            const agent = agents.get(session.agent);
            if (!agent) {
                counts.sessionsWithoutAgent += 1;
                continue;
            }

            const rows: StoredMessageRow[] = (
                await db.raw(
                    `SELECT message_id, session, content, model, "createdAt" FROM agent_messages
                     WHERE session = ? ORDER BY "createdAt" ASC LIMIT ?`,
                    [session.session, MAX_MESSAGES_PER_SESSION],
                )
            ).rows;
            const messages = parseSessionRows(rows).map((r) => r.message);
            const score = session.feedback === null ? undefined : Number(session.feedback);
            const feedback = score === 0 || score === 1 ? score : undefined;

            // One fixture per session (the first qualifying turn), so a few long sessions cannot fill a set.
            let fixture: Fixture | null = null;
            for (const id of selectAssistantTurns(set, messages)) {
                fixture = cutFixture(rows, id, { instance, set, agent, ...(feedback !== undefined ? { feedback } : {}) });
                if (fixture) break;
            }
            if (!fixture) {
                counts.sessionsWithoutTurn += 1;
                continue;
            }
            const file = fixtureFilePath(fixtureDir, fixture);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify(fixture, null, 2));
            counts.written += 1;
        }
    } finally {
        await db.destroy();
    }

    console.log(
        `[replay] ${instance}/${set}: ${counts.written} fixtures written from ${counts.sessions} sessions ` +
            `(${counts.sessionsWithoutTurn} without a qualifying turn, ${counts.sessionsWithoutAgent} without an agent).`,
    );
}

main().catch((error) => {
    // The message only: an error object from the driver can carry query parameters.
    console.error(`[replay] extraction failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
});
