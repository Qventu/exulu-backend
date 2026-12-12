import { MAX_BATCHES, candidateQuery, pageCandidates, withOneRetry, type QueryFn } from "./paging";

/** A fake database of `total` candidate rows that honours the LIMIT/OFFSET bindings. */
const fakeQuery = (total: number) => {
    const calls: { sql: string; bindings: unknown[] }[] = [];
    const query: QueryFn = async (sql, bindings) => {
        calls.push({ sql, bindings });
        const [, limit, offset] = bindings as [number, number, number];
        return Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => ({ n: offset + i }));
    };
    return { query, calls };
};

const run = (total: number, limit: number, accept: (n: number) => boolean) => {
    const db = fakeQuery(total);
    const promise = pageCandidates<{ n: number }>({ set: "retrieval", minMessages: 2, limit, query: db.query, handle: async (c) => accept(c.n) });
    return { db, promise };
};

describe("pageCandidates", () => {
    test("stops as soon as the limit is written, mid-batch", async () => {
        const { db, promise } = run(100, 5, () => true);
        expect(await promise).toEqual({ examined: 5, rejected: 0, written: 5, batches: 1 });
        expect(db.calls).toHaveLength(1);
    });

    test("rejected candidates pull in further batches", async () => {
        const { db, promise } = run(100, 4, (n) => n % 2 === 0);
        expect(await promise).toEqual({ examined: 7, rejected: 3, written: 4, batches: 2 });
        expect(db.calls.map((c) => c.bindings[2])).toEqual([0, 4]);
    });

    test("stops when the candidates run out", async () => {
        const { db, promise } = run(6, 4, (n) => n < 2);
        expect(await promise).toEqual({ examined: 6, rejected: 4, written: 2, batches: 2 });
        expect(db.calls).toHaveLength(2); // the second batch was short: no third query
    });

    test("an empty first batch ends the run", async () => {
        const { promise } = run(0, 4, () => true);
        expect(await promise).toEqual({ examined: 0, rejected: 0, written: 0, batches: 1 });
    });

    test("stops after 10 batches even when candidates remain", async () => {
        const { db, promise } = run(10_000, 3, () => false);
        expect(await promise).toEqual({ examined: 30, rejected: 30, written: 0, batches: MAX_BATCHES });
        expect(db.calls).toHaveLength(10);
    });

    test("every query is bounded by LIMIT and none scans message content", async () => {
        const { db, promise } = run(100, 3, (n) => n % 5 === 0);
        await promise;
        for (const call of db.calls) {
            expect(call.sql).toMatch(/LIMIT \?/);
            expect(call.bindings[1]).toBe(3);
            expect(call.sql).not.toMatch(/ILIKE/i);
        }
        for (const set of ["retrieval", "multi-turn", "late-turn"] as const) {
            const { sql } = candidateQuery(set, 2, 10, 0);
            expect(sql).toMatch(/LIMIT \? OFFSET \?/);
            expect(sql).not.toMatch(/ILIKE|context/i);
        }
    });

    test("retrieval puts feedback first, the other sets do not", () => {
        expect(candidateQuery("retrieval", 2, 1, 0).sql).toContain("(fb.score IS NOT NULL) DESC");
        expect(candidateQuery("late-turn", 2, 1, 0).sql).not.toContain("fb.score IS NOT NULL");
    });
});

describe("withOneRetry", () => {
    const noSleep = jest.fn(async () => undefined);
    beforeEach(() => noSleep.mockClear());

    test("a first success is not retried and does not wait", async () => {
        const fn = jest.fn(async () => "ok");
        expect(await withOneRetry(fn, 2000, noSleep)).toBe("ok");
        expect(fn).toHaveBeenCalledTimes(1);
        expect(noSleep).not.toHaveBeenCalled();
    });

    test("one failure waits 2 s and retries once", async () => {
        const fn = jest.fn().mockRejectedValueOnce(new Error("Connection terminated unexpectedly")).mockResolvedValueOnce("ok");
        expect(await withOneRetry(fn, 2000, noSleep)).toBe("ok");
        expect(fn).toHaveBeenCalledTimes(2);
        expect(noSleep).toHaveBeenCalledWith(2000);
    });

    test("the first error's message is logged on one line before the retry, nothing else of the error", async () => {
        const error = Object.assign(new Error("Connection terminated\nunexpectedly"), { parameters: ["secret"] });
        const fn = jest.fn().mockRejectedValueOnce(error).mockResolvedValueOnce("ok");
        const log = jest.fn();
        await withOneRetry(fn, 2000, noSleep, log);
        expect(log).toHaveBeenCalledTimes(1);
        const line = log.mock.calls[0][0] as string;
        expect(line).toContain("Connection terminated unexpectedly");
        expect(line).not.toContain("\n");
        expect(line).not.toContain("secret");
    });

    test("a second failure is thrown, with no third attempt", async () => {
        const fn = jest.fn().mockRejectedValue(new Error("down"));
        await expect(withOneRetry(fn, 2000, noSleep, jest.fn())).rejects.toThrow("down");
        expect(fn).toHaveBeenCalledTimes(2);
    });
});
