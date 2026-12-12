// Candidate paging and the one connection retry of the extraction. Pure: the query function and
// the per-candidate handler are injected, so none of this needs a database.
import type { FixtureSet } from "./fixture";

/** Candidate batches read at most per run (each batch is `limit` sessions). */
export const MAX_BATCHES = 10;
/** Pause before the single retry of the first verification query. */
export const RETRY_DELAY_MS = 2000;

export type QueryFn = (sql: string, bindings: unknown[]) => Promise<unknown[]>;

/**
 * The candidate-session query: cheap (message count, feedback first for the retrieval set, newest
 * first) and always bounded by LIMIT. Whether a session holds a context-search tool part is
 * decided in JS on the rows loaded for it, never with a content scan in SQL.
 */
export function candidateQuery(set: FixtureSet, minMessages: number, batchSize: number, offset: number): { sql: string; bindings: unknown[] } {
    const feedbackFirst = set === "retrieval" ? "(fb.score IS NOT NULL) DESC," : "";
    return {
        sql: `SELECT s.id::text AS session, s.agent::text AS agent, fb.score AS feedback
                 FROM agent_sessions s
                 JOIN LATERAL (
                     SELECT count(*) AS n, max(m."createdAt") AS last_at
                     FROM agent_messages m WHERE m.session = s.id::text
                 ) msgs ON true
                 LEFT JOIN LATERAL (
                     SELECT min(f.score) AS score FROM feedback f WHERE f.session::text = s.id::text
                 ) fb ON true
                 WHERE msgs.n >= ?
                 ORDER BY ${feedbackFirst} msgs.last_at DESC, s.id
                 LIMIT ? OFFSET ?`,
        bindings: [minMessages, batchSize, offset],
    };
}

export type PagingResult = { examined: number; rejected: number; written: number; batches: number };

/**
 * Pages through candidates, `limit` per batch and at most MAX_BATCHES batches, until `limit`
 * fixtures are written or the candidates run out (a short batch). `handle` returns true when it
 * wrote a fixture; anything else counts as rejected. Strictly sequential.
 */
export async function pageCandidates<T>(args: {
    set: FixtureSet;
    minMessages: number;
    limit: number;
    query: QueryFn;
    handle: (candidate: T) => Promise<boolean>;
}): Promise<PagingResult> {
    const result: PagingResult = { examined: 0, rejected: 0, written: 0, batches: 0 };
    while (result.written < args.limit && result.batches < MAX_BATCHES) {
        const { sql, bindings } = candidateQuery(args.set, args.minMessages, args.limit, result.batches * args.limit);
        const batch = (await args.query(sql, bindings)) as T[];
        result.batches += 1;
        for (const candidate of batch) {
            if (result.written >= args.limit) break;
            result.examined += 1;
            if (await args.handle(candidate)) result.written += 1;
            else result.rejected += 1;
        }
        if (batch.length < args.limit) break; // candidates ran out
    }
    return result;
}

/** Runs `fn`; if it throws, waits and tries exactly once more (the first tunnel connection may be dropped). */
export async function withOneRetry<T>(
    fn: () => Promise<T>,
    delayMs: number = RETRY_DELAY_MS,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line: string) => void = console.error,
): Promise<T> {
    try {
        return await fn();
    } catch (error) {
        // The message only, on one line: a driver error object can carry query parameters.
        const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
        log(`[replay] first attempt failed (${message}); retrying once in ${delayMs} ms.`);
        await sleep(delayMs);
        return fn();
    }
}
