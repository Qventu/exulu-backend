// Extracts replay fixtures from one instance's chat history, read-only.
// Usage: npx tsx scripts/replay-eval/extract-fixtures.ts --instance newlift --set retrieval [--limit 200] [--per-session 1]
//
// Connection: REPLAY_PG_HOST, REPLAY_PG_PORT, REPLAY_PG_USER, REPLAY_PG_DATABASE and optional
// REPLAY_PG_PASSWORD only (never .env / POSTGRES_*). The session is read-only at the Postgres
// level and every statement is bounded (guard.ts). Output: one JSON file per fixture under
// <REPLAY_FIXTURE_DIR>/<instance>/<set>/, a directory outside every repository. Fixtures hold
// customer content, so this script prints counts only, never content.
//
// The selection and cutting logic lives in fixture.ts (unit-tested); this file only queries,
// one statement at a time, and writes. Candidate sessions are paged (paging.ts); whether a
// session has a context-search tool part is decided in JS, never by a content scan in SQL.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import knexFactory from "knex";
import { flagValue } from "./args";
import { readOnlyPgConfig, resolveFixtureDir } from "./guard";
import { pageCandidates, withOneRetry, type PagingResult, type QueryFn } from "./paging";
import {
    FIXTURE_SETS,
    cutFixture,
    fixtureFilePath,
    parseSessionRows,
    selectCutTurns,
    type Fixture,
    type FixtureSet,
    type StoredMessageRow,
} from "./fixture";

/** Messages a session needs before it can hold a turn of the set (user + assistant per turn). */
const MIN_MESSAGES: Record<FixtureSet, number> = { retrieval: 2, "multi-turn": 6, "late-turn": 14 };
const MAX_MESSAGES_PER_SESSION = 500;

const arg = (name: string): string | undefined => flagValue(process.argv, name);

function parseArgs(): { instance: string; set: FixtureSet; limit: number; perSession: number } {
    const instance = arg("instance");
    if (!instance || !/^[A-Za-z0-9._-]+$/.test(instance)) throw new Error("--instance <name> is required (letters, digits, . _ -)");
    const set = arg("set") as FixtureSet | undefined;
    if (!set || !FIXTURE_SETS.includes(set)) throw new Error(`--set must be one of ${FIXTURE_SETS.join(", ")}`);
    const rawLimit = arg("limit") ?? "200";
    const limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit <= 0) throw new Error(`--limit must be a positive integer, got "${rawLimit}"`);
    const rawPerSession = arg("per-session") ?? "1";
    const perSession = Number(rawPerSession);
    if (!Number.isInteger(perSession) || perSession <= 0) throw new Error(`--per-session must be a positive integer, got "${rawPerSession}"`);
    if (perSession > 1 && set !== "late-turn") throw new Error("--per-session above 1 applies to the late-turn set only.");
    return { instance, set, limit, perSession };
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
    const { instance, set, limit, perSession } = parseArgs();
    const fixtureDir = resolveFixtureDir(process.env, repoRoots());
    const pg = readOnlyPgConfig(process.env);
    const db = knexFactory({ client: "pg", connection: pg, pool: { min: 0, max: 1 } });

    let paging: PagingResult = { examined: 0, rejected: 0, written: 0, batches: 0 };
    const counts = { sessions: 0, written: 0, fixtures: 0, sessionsWithoutTurn: 0, sessionsWithoutAgent: 0 };
    try {
        const readOnly = await withOneRetry(() => db.raw("SHOW default_transaction_read_only"));
        if (readOnly.rows?.[0]?.default_transaction_read_only !== "on") {
            throw new Error("The database session is not read-only; refusing to continue.");
        }

        const agents = new Map<string, Fixture["agent"] | null>();
        const handle = async (session: SessionRow): Promise<boolean> => {
            counts.sessions += 1;
            if (!session.agent) {
                counts.sessionsWithoutAgent += 1;
                return false;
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
                return false;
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

            // Default: one fixture per session (the first qualifying turn), so a few long sessions
            // cannot fill a set. With --per-session n (late-turn) up to n spread-out turns are cut.
            // For the retrieval set the context-search test happens here, in selectCutTurns.
            const fixtures: Fixture[] = [];
            for (const id of selectCutTurns(set, messages, perSession)) {
                const cut = cutFixture(rows, id, { instance, set, agent, ...(feedback !== undefined ? { feedback } : {}) });
                if (!cut) continue;
                fixtures.push(cut);
                if (perSession <= 1) break;
            }
            if (fixtures.length === 0) {
                counts.sessionsWithoutTurn += 1;
                return false;
            }
            for (const fixture of fixtures) {
                const file = fixtureFilePath(fixtureDir, fixture);
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, JSON.stringify(fixture, null, 2));
                counts.fixtures += 1;
            }
            return true;
        };

        const query: QueryFn = async (sql, bindings) => (await db.raw(sql, bindings)).rows;
        paging = await pageCandidates<SessionRow>({ set, minMessages: MIN_MESSAGES[set], limit, query, handle });
        counts.written = paging.written;
    } finally {
        await db.destroy();
    }

    console.log(
        `[replay] ${instance}/${set}: ${counts.fixtures} fixtures written from ${counts.written} of ${counts.sessions} sessions ` +
            `(${counts.sessionsWithoutTurn} without a qualifying turn, ${counts.sessionsWithoutAgent} without an agent).`,
    );
    console.log(`[replay] candidates: ${paging.examined} examined, ${paging.rejected} rejected, in ${paging.batches} batches.`);
}

main().then(
    // Backstop: main() destroys the pool in its finally, yet the process was reported to linger for
    // minutes after the summary. Everything is printed and the connection is gone, so end now.
    () => process.exit(0),
).catch((error) => {
    // The message only: an error object from the driver can carry query parameters.
    console.error(`[replay] extraction failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
});
