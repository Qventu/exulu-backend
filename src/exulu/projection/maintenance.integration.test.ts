import knex from "knex";
import { maintainProjection, runProjectionJob } from "./maintenance";
import { chunkCoordinates, clearProjectionCache, dropProjection } from "./store";

const url = process.env.EXULU_KB_TEST_URL;
(url ? it : it.skip)(
  "fits, extends, repairs and refits a real pgvector context",
  async () => {
    const db = knex({ client: "pg", connection: url });
    const trx = await db.transaction();
    const contextId = "projection_test";
    const maintain = () => maintainProjection(trx, contextId, { sample: 20 });
    try {
      await trx.raw("CREATE EXTENSION IF NOT EXISTS vector");
      await trx.raw("CREATE SCHEMA projection_test");
      await trx.raw("SET LOCAL search_path = projection_test, public");
      await trx.raw(`
    CREATE TABLE context_projections(context text primary key, dims int, components int, mean jsonb, basis jsonb,
      map jsonb, intercept jsonb, method text, version int, sample_size int,population int, residual real, fitted_at timestamp);
    CREATE TABLE context_map_topics(context text, topic_index int,label text,count int,x real,y real,z real,version int,fitted_at timestamp);
    CREATE TABLE projection_test_items(id uuid primary key DEFAULT gen_random_uuid(), archived boolean, rights_mode text);
    CREATE TABLE projection_test_chunks(id uuid primary key DEFAULT gen_random_uuid(), source uuid,embedding vector(3),
     fts tsvector,px real,py real,pz real,"createdAt" timestamp DEFAULT clock_timestamp())`);
      const add = async (n: number, archived = false) => {
        await trx.raw(
          `WITH newrows AS (
       INSERT INTO projection_test_items(archived,rights_mode) SELECT ?, 'private' FROM generate_series(1,?::int) RETURNING id
     ) INSERT INTO projection_test_chunks(source, embedding, fts)
     SELECT id, ARRAY[random(),random(),random()]::vector, to_tsvector('simple','sensitivephrase') FROM newrows`,
          [archived, n],
        );
      };
      // A concurrent worker must skip the context without waiting for the fit.
      const contexts = [{ id: contextId }, { id: "ignored", active: false }];
      const processChange = (id?: string) => runProjectionJob(trx, contexts, id, { sample: 20 });
      const other = await db.transaction();
      try {
        await other.raw("SELECT pg_advisory_xact_lock(hashtextextended(?,0))", [
          "exulu:map:projection_test",
        ]);
        expect(await maintain()).toBe("busy");
        await expect(processChange(contextId)).rejects.toThrow("busy");
      } finally {
        await other.rollback();
      }
      await add(19);
      await add(2, true);
      const coords = () => chunkCoordinates({ db: trx, contextId, vectors: [[0.1, 0.2, 0.3]] });
      expect(await coords()).toEqual([null]);
      expect(await maintain()).toBe("unchanged");
      await add(1);
      expect(await maintain()).toBe("fitted");
      expect(await trx("context_map_topics").whereILike("label", "%sensitivephrase%")).toHaveLength(
        0,
      );
      expect((await trx("context_map_topics")).length).toBeGreaterThan(0);
      expect((await coords())[0]).toMatchObject({
        x: expect.any(Number),
        y: expect.any(Number),
        z: expect.any(Number),
      });
      const [first, second] = await trx("projection_test_chunks").whereNotNull("px").limit(2);
      await trx("projection_test_chunks").where({ id: first.id }).update({ px: null });
      expect(await maintain()).toBe("repaired");
      expect(
        Number.isFinite((await trx("projection_test_chunks").where({ id: first.id }).first()).px),
      ).toBe(true);
      expect((await trx("projection_test_chunks").where({ id: second.id }).first()).px).toEqual(
        second.px,
      );
      await add(4);
      expect(await maintain()).toBe("repaired");
      await add(1);
      expect(await maintain()).toBe("fitted");
      expect(await maintain()).toBe("unchanged");
      expect((await trx("context_projections").first()).population).toBe(25);
      expect((await trx("context_projections").first()).sample_size).toBe(20);
      // An embedder change in another process must invalidate a warm cache.
      await trx("context_projections").delete();
      expect(await coords()).toEqual([null]);
      expect(await maintain()).toBe("fitted");
      await dropProjection(trx, contextId);
      expect(await coords()).toEqual([null]);
      expect(await processChange()).toBe("skipped"); // retired scheduler payload
      expect(await processChange("ignored")).toBe("skipped");
      expect(await processChange("removed")).toBe("skipped");
      expect(await trx("context_projections")).toHaveLength(0);
      expect(await processChange(contextId)).toBe("fitted");
      await trx("projection_test_chunks").delete();
      expect(await processChange(contextId)).toBe("cleared");
      expect(await trx("context_map_topics")).toHaveLength(0);
      expect(await coords()).toEqual([null]);
      expect(await maintainProjection(trx, contextId, { enabled: false })).toBe("disabled");
    } finally {
      clearProjectionCache();
      await trx.rollback();
      await db.destroy();
    }
  },
  60000,
);
