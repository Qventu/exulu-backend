/**
 * Point EXULU_KB_TEST_URL at a throwaway PostgreSQL with pgvector available.
 * All DDL and data are isolated in a temporary schema and rolled back.
 */
import knex from "knex";
import * as uploads from "@SRC/uppy";
import { coreSchemas } from "@SRC/postgres/core-schema";
import { migrateKnowledgePermission } from "@SRC/postgres/init-exulu-db";
import { rolesSchema } from "@EE/schemas";
import * as embeddings from "./resolve-embedder";
import * as statistics from "./statistics";
// Use the bundled ranks, keeping the real tokenizer and chunker offline.
jest.mock("tiktoken/load", () => ({
  load: async () => jest.requireActual("tiktoken/encoders/cl100k_base.json"),
}));
import { ApolloServer } from "@apollo/server";
import { replaceItemChunks } from "./chunk-writes";
import { createMemoryTools } from "./memory/tools";
import { exuluApp } from "./app/singleton";
import * as postgres from "@SRC/postgres/client";
import * as embeddingModels from "./litellm/parse-embedding-models";
import { createSDL } from "@SRC/graphql/schemas";
import { syncContextTables } from "@SRC/postgres/context-tables";
import { ExuluContext } from "./context";
import { ContextRegistry, ensureContextRegistry, createKnowledgeBase } from "./managed-contexts";

const url = process.env.EXULU_KB_TEST_URL;
(url ? it : it.skip)(
  "provisions, publishes, extends and reloads a base on PostgreSQL",
  async () => {
    const db = knex({ client: "pg", connection: url });
    const trx = await db.transaction();
    const previous = process.env.EXULU_USE_LITELLM;
    let server: ApolloServer<any> | undefined;
    try {
      await trx.raw("CREATE EXTENSION IF NOT EXISTS vector");
      await trx.raw("CREATE SCHEMA kb_test");
      await trx.raw("SET LOCAL search_path = kb_test, public");
      await trx.raw(
        'CREATE TABLE roles (id uuid primary key default gen_random_uuid(), name text, agents text, "updatedAt" timestamp)',
      );
      await trx("roles").insert([
        { name: "existing", agents: "write" },
        { name: "reader", agents: "read" },
        { name: "external", agents: null },
      ]);
      await migrateKnowledgePermission(trx);
      expect(await trx("roles").orderBy("name").pluck("knowledge")).toEqual([
        "write",
        null,
        "read",
      ]);
      await trx("roles").where({ name: "existing" }).update({ knowledge: null });
      await migrateKnowledgePermission(trx);
      expect((await trx("roles").where({ name: "existing" }).first()).knowledge).toBeNull();

      await trx.schema.createTable("platform_configurations", (t) => {
        t.text("config_key").unique();
        t.jsonb("config_value");
        t.text("description");
      });
      await trx.raw("CREATE TABLE context_projections (context text)");
      await trx.raw("CREATE TABLE entity_type_settings (context text, active boolean)");
      await trx.raw(
        "CREATE TABLE rbac (entity text, target_resource_id uuid, access_type text, user_id int, role_id text)",
      );
      jest.spyOn(statistics, "updateStatistic").mockResolvedValue(undefined);
      jest.spyOn(embeddings, "resolveEmbedder").mockResolvedValue({
        model: "test_model",
        dimensions: 3,
        maxChunkSize: 64,
        maxBatchSize: 10,
        embed: async (texts) => texts.map(() => [1, 0, 0]),
      });
      jest.spyOn(postgres, "postgresClient").mockResolvedValue({ db: trx });
      process.env.EXULU_USE_LITELLM = "true";
      const model = {
        model_name: "test_model",
        dimensionality: 3,
        maxChunkSize: 64,
        maxBatchSize: 10,
      };
      jest.spyOn(embeddingModels, "parseEmbeddingModels").mockReturnValue([model]);
      const modelInfo = jest.spyOn(embeddingModels, "getEmbeddingModelInfo").mockReturnValue(model);

      const legacy = new ExuluContext({
        id: "legacy_base",
        name: "Legacy",
        description: "",
        active: true,
        fields: [{ name: "document", type: "file" }],
        sources: [],
      });
      const registry = new ContextRegistry([legacy]);
      await registry.initialize(trx);
      expect(registry.enabled).toBe(false);
      await ensureContextRegistry(trx);
      await ensureContextRegistry(trx);
      await registry.initialize(trx);
      const worker = new ContextRegistry([legacy]);
      await worker.initialize(trx);
      const user = { id: 8, role: { id: "staff", knowledge: "write" } } as any;
      const build = (contexts: ExuluContext[]) =>
        createSDL(
          [
            rolesSchema,
            coreSchemas.get().agentsSchema(),
            {
              type: "jobs",
              name: { singular: "transcription_job", plural: "transcription_jobs" },
              fields: [{ name: "name", type: "text" }],
            } as any,
          ],
          contexts,
          [],
          { fileUploads: { s3Bucket: "files", s3prefix: "work" } } as any,
          [],
          registry,
        );
      let schema = build([...registry.contexts]);
      server = new ApolloServer({ schema });
      await server.start();
      registry.onChange = async (next) => {
        schema = build(next);
        const replacement = new ApolloServer({ schema });
        await replacement.start();
        const previousServer = server!;
        server = replacement;
        await previousServer.stop();
      };
      const run = async (source: string, input?: unknown, caller = user) => {
        const { body } = await server!.executeOperation(
          { query: source, variables: { input } },
          { contextValue: { user: caller, db: trx } },
        );
        if (body.kind !== "single") throw new Error("Unexpected incremental result");
        const { errors, data } = body.singleResult;
        if (errors) throw new Error(errors[0]!.message);
        return data as any;
      };

      const staff = await trx("roles").where({ name: "existing" }).first();
      const grant = (level: string) =>
        `mutation {rolesUpdateOneById(id: "${staff.id}", input: {knowledge: ${level}}) {item {agents knowledge}}}`;
      const roleAdmin = { ...user, super_admin: true };
      await expect(run(grant('"write"'))).rejects.toThrow(/change roles/);
      expect((await run(grant('"read"'), undefined, roleAdmin)).rolesUpdateOneById.item).toEqual({
        agents: "write",
        knowledge: "read",
      });
      expect((await run(grant("null"), undefined, roleAdmin)).rolesUpdateOneById.item).toEqual({
        agents: "write",
        knowledge: null,
      });
      await migrateKnowledgePermission(trx);
      expect((await trx("roles").where({ id: staff.id }).first()).knowledge).toBeNull();
      await run("{ contexts { items { id fields } } }");
      const create =
        "mutation($input: CreateKnowledgeBaseInput!) { createKnowledgeBase(input: $input) }";
      const agentEditor = { ...user, role: { id: "staff", agents: "write" } };
      const reader = { ...user, role: { id: "staff", agents: "write", knowledge: "read" } };
      expect(
        await run(
          "{ contexts { items { id } } knowledgeBaseOptions { models } }",
          undefined,
          agentEditor,
        ),
      ).toEqual({ contexts: { items: [] }, knowledgeBaseOptions: null });
      await expect(run(create, { name: "Hidden" }, agentEditor)).rejects.toThrow(/unavailable/);
      await expect(run(create, { name: "Hidden" }, reader)).rejects.toThrow(/unavailable/);
      expect(
        (await run("{knowledgeBaseOptions {filesEnabled}}")).knowledgeBaseOptions.filesEnabled,
      ).toBe(true);
      await expect(run(create, { name: "Bad cover", cover: 6 })).rejects.toThrow();
      const { createKnowledgeBase: id } = await run(create, { name: "Support", cover: 2 });
      expect(registry.contexts[0]).toBe(legacy);
      expect(legacy.fields[0]?.name).toBe("document");
      expect(registry.contexts[1]?.embedder?.model).toBe("test_model");
      expect(schema.getType("legacy_base_items")).toBeDefined();
      expect(schema.getQueryType()?.getFields()[id + "_itemsVectorSearch"]).toBeDefined();
      const item = await run(
        `mutation { ${id}_itemsCreateOne(input:{name:"Hello", content:"Welcome"}) { item { id name content } } }`,
      );
      expect(item[id + "_itemsCreateOne"].item.content).toBe("Welcome");
      expect((await trx(id + "_items").first()).rights_mode).toBe("private");

      const itemId = item[id + "_itemsCreateOne"].item.id;
      await trx.raw("CREATE TABLE job_results(item text, context text, state text, type text)");
      const stats = `{ contextById(id:"${id}") { item_count stuck_count last_updated_at indexing_count indexing_ids review_items {id} management {cover} } }`;
      expect((await run(stats)).contextById).toMatchObject({
        item_count: 1,
        management: { cover: 2 },
      });
      expect((await run(stats, undefined, { ...reader, id: 9 })).contextById).toMatchObject({
        item_count: 0,
        review_items: [],
        last_updated_at: null,
      });
      const originalItem = await trx(id + "_items")
        .where({ id: itemId })
        .first();
      await trx(id + "_items")
        .where({ id: itemId })
        .update({ chunks_count: 0 });
      expect((await run(stats, undefined, reader)).contextById.review_items).toEqual([
        { id: itemId },
      ]);
      await trx("job_results").insert(
        ["processor", "embedder"].map((type) => ({
          type,
          state: "waiting",
          context: id,
          item: itemId,
        })),
      );
      expect((await run(stats)).contextById).toMatchObject({
        indexing_count: 1,
        indexing_ids: [itemId],
        review_items: [],
      });
      expect((await run(stats, undefined, { ...reader, id: 9 })).contextById.indexing_ids).toEqual(
        [],
      );
      await trx(id + "_items")
        .where({ id: itemId })
        .update({ chunks_count: originalItem.chunks_count });
      const readItem = `{ ${id}_itemsById(id: "${itemId}") { name } }`;
      expect((await run(readItem, undefined, reader))[id + "_itemsById"].name).toBe("Hello");
      await expect(run(readItem, undefined, agentEditor)).rejects.toThrow(/Knowledge read/);
      await expect(
        run(
          `mutation { ${id}_itemsCreateOne(input: {name: "Refused"}) { item {id} } }`,
          undefined,
          reader,
        ),
      ).rejects.toThrow(/Knowledge write/);
      await expect(
        run(
          `mutation { ${id}_itemsUpdateOneById(id: "${itemId}", input: {name: "Refused"}) {item {id}} }`,
          undefined,
          reader,
        ),
      ).rejects.toThrow(/Knowledge write/);
      const search = (who: number, method: "cosineDistance" | "tsvector") =>
        registry.contexts[1]!.search({
          query: "Welcome",
          method,
          sort: undefined,
          user: { ...user, id: who },
          itemFilters: [],
          chunkFilters: [],
          limit: 5,
          page: 1,
          trigger: "api",
        });
      expect((await search(8, "cosineDistance")).chunks[0]?.chunk_content).toContain("Welcome");
      expect((await search(8, "tsvector")).chunks).toHaveLength(1);
      expect((await search(9, "cosineDistance")).chunks).toHaveLength(0);

      const edit =
        "mutation($input: UpdateKnowledgeBaseInput!) { updateKnowledgeBase(input: $input) }";
      const change = {
        id,
        revision: 1,
        cover: 4,
        name: "Help",
        description: "Customer support",
        addFields: [{ name: "category", type: "shortText", index: true }],
      };
      await expect(run(edit, change, { ...user, id: 9 })).rejects.toThrow(/cannot edit/);
      await run(edit, change);
      expect((await run(stats)).contextById.management.cover).toBe(4);
      await expect(run(edit, change)).rejects.toThrow(/changed/);
      await worker.refresh(trx);
      expect(worker.contexts[1]?.fields.map((f) => f.name)).toEqual(["content", "category"]);
      expect(worker.contexts[1]?.name).toBe("Help");
      const restarted = new ContextRegistry([legacy]);
      await restarted.initialize(trx);
      expect(restarted.contexts[1]?.embedder?.model).toEqual("test_model");
      await syncContextTables(trx, restarted.contexts[1]!, true);
      expect(await trx(id + "_items").first()).toMatchObject({ name: "Hello", category: null });
      expect((schema.getType(id + "_itemsInput") as any).getFields().category).toBeDefined();
      await run(
        `mutation { ${id}_itemsUpdateOneById(id: "${itemId}", input: {category: "Shipping"}) { item { category } } }`,
      );
      expect((await trx(id + "_chunks").first()).content).toContain("Shipping");
      const indexes = await trx("pg_indexes").where({ schemaname: "kb_test" }).pluck("indexname");
      expect(indexes).toEqual(
        expect.arrayContaining([
          id + "_items_fts_gin_idx",
          id + "_items_f_category_idx",
          id + "_chunks_source_idx",
          id + "_chunks_embedding_hnsw_cosine",
          id + "_chunks_fts_gin_idx",
        ]),
      );

      // DDL failed after the definition, model setting and items table had been written.
      modelInfo.mockImplementationOnce(() => {
        throw new Error("Missing model");
      });
      await expect(
        createKnowledgeBase(
          trx,
          registry.contexts,
          user,
          { name: "Failed" },
          { models: ["test_model"], queues: [], defaultQueue: null },
        ),
      ).rejects.toThrow("Missing model");
      expect(await trx("context_definitions").pluck("name")).toEqual(["Help"]);
      expect(await trx("platform_configurations").pluck("config_key")).toEqual([
        "context_embedder:" + id,
      ]);
      expect(
        await trx("pg_tables")
          .where({ schemaname: "kb_test" })
          .whereLike("tablename", "%_items")
          .pluck("tablename"),
      ).toEqual([id + "_items"]);

      const bytes = jest
        .spyOn(uploads, "getS3ObjectBytes")
        .mockResolvedValue(Buffer.from("Packing list"));
      await run(edit, {
        ...change,
        revision: 2,
        addFields: [
          { name: "document", type: "file", fileKind: "documents" },
          { name: "stage", type: "enum", enumValues: ["Draft", "Final"], index: true },
          { name: "due", type: "date" },
          { name: "ref", type: "uuid" },
          { name: "source_code", type: "code" },
          { name: "notes", type: "longText" },
        ],
      });
      await worker.refresh(trx);
      await syncContextTables(trx, worker.contexts[1]!, true);
      expect(await trx.schema.hasColumn(id + "_items", "document_s3key")).toBe(true);
      expect(await trx.schema.hasColumn(id + "_items", "document")).toBe(false);
      const withFile = (key: string) =>
        `mutation { ${id}_itemsUpdateOneById(id: "${itemId}", input: { document_s3key: "${key}", stage: DRAFT, due: "2026-01-03", ref: "${itemId}", notes: "Some text", source_code: "example" }) {item { stage document_s3key due ref }} }`;
      await expect(run(withFile("files/work/user_42/book.txt"))).rejects.toThrow(/shared/);
      expect(bytes).not.toHaveBeenCalled();
      const saved = await run(withFile("files/work/global/book.txt"));
      expect(saved[id + "_itemsUpdateOneById"].item).toMatchObject({
        stage: "DRAFT",
        ref: itemId,
        document_s3key: "files/work/global/book.txt",
      });
      expect(bytes).toHaveBeenCalledWith("work/global/book.txt", expect.anything());
      expect((await trx(id + "_chunks").first()).content).toContain("Packing list");
      // Advanced choices survive the same reload on a separate worker.
      const queue = { queue: { name: "documents" } };
      jest.spyOn(exuluApp, "get").mockReturnValue({
        queues: () => [queue],
        agent: (id: string) => trx("agents").where({ id }).first(),
      } as any);
      await expect(run(create, { name: "Unrelated queue", queue: "documents" })).rejects.toThrow(
        /queue/,
      );
      const admin = { ...user, super_admin: true };
      const { createKnowledgeBase: manualsId } = await run(
        create,
        {
          name: "Manuals",
          model: "test_model",
          queue: "documents",
          chunker: "recursive",
          fields: [
            { name: "part", type: "shortText", index: true },
            { name: "stage", type: "enum", enumValues: ["Open", "Closed"] },
            { name: "drawing", type: "file", fileKind: "images" },
          ],
        },
        admin,
      );
      expect(
        (schema.getType(id + "_stageEnum") as any).getValues().map((v: any) => v.name),
      ).toEqual(["DRAFT", "FINAL"]);
      expect(
        (schema.getType(manualsId + "_stageEnum") as any).getValues().map((v: any) => v.name),
      ).toEqual(["OPEN", "CLOSED"]);
      const changed = jest.fn(async () => {});
      worker.onChange = changed;
      await Promise.all([worker.refresh(trx), worker.refresh(trx)]);
      expect(changed).toHaveBeenCalledTimes(1);
      const manuals = worker.contexts.find((context) => context.id === manualsId)!;
      expect(await manuals.embedder?.queue).toBe(queue);
      const result = await manuals.chunker!(
        { id: "manual", name: "Manual", content: "# Chapter\nShipping", part: "P100" },
        64,
        {} as any,
      );
      expect(result.chunks.map((chunk) => chunk.content).join(" ")).toContain("P100");
      const { contextById } = await run(
        `{ knowledgeBaseOptions { filesEnabled }
           contextById(id: "${manualsId}") { id management { chunker canEdit } embedder { model queue } } }`,
      );
      expect(contextById).toMatchObject({
        id: manualsId,
        management: { chunker: "recursive", canEdit: true },
        embedder: { model: "test_model", queue: "documents" },
      });

      const pool = "mutation($input: CreateMemoryPoolInput!) {createMemoryPool(input: $input)}";
      const poolEditor = { ...user, role: { ...user.role, agents: "write" } };
      for (const caller of [reader, user, agentEditor, { ...admin, type: "api" }]) {
        expect(
          (await run("{memoryPoolOptions {types}}", undefined, caller)).memoryPoolOptions,
        ).toBeNull();
        await expect(run(pool, { name: "Denied" }, caller)).rejects.toThrow("unavailable");
      }
      const defaults = (await run("{memoryPoolOptions {models types}}", undefined, poolEditor))
        .memoryPoolOptions;
      expect(defaults.types).toContain("PREFERENCE");
      await expect(run(pool, { name: "Bad", types: ["a", "A"] }, poolEditor)).rejects.toThrow(
        "unique",
      );
      const { createMemoryPool: poolId } = await run(pool, { name: "Team learning" }, poolEditor);
      await expect(run(pool, { name: "team learning" }, poolEditor)).rejects.toThrow(
        "already in use",
      );
      const { createMemoryPool: pool2 } = await run(
        pool,
        { name: "Support", types: ["case", "LESSON"] },
        poolEditor,
      );
      expect(
        (schema.getType(poolId + "_typeEnum") as any).getValues().map((v: any) => v.name),
      ).toEqual(defaults.types);
      expect(
        (schema.getType(pool2 + "_typeEnum") as any).getValues().map((v: any) => v.name),
      ).toEqual(["CASE", "LESSON"]);
      expect(
        (
          await run(
            `{contextById(id:"${poolId}"){id memoryBase{ok} management{canEdit}}}`,
            undefined,
            agentEditor,
          )
        ).contextById,
      ).toEqual({ id: poolId, memoryBase: { ok: true }, management: null });
      await worker.refresh(trx);
      const restored = worker.contexts.find((context) => context.id === poolId)!;
      expect(restored.configuration?.defaultRightsMode).toEqual("private");
      expect(restored.embedder?.model).toEqual("test_model");
      const changes = jest.spyOn(exuluApp, "chunksChanged");
      const record = await run(
        `mutation { ${poolId}_itemsCreateOne(input:{name:"Formatting",information:"Use metric units",type:PREFERENCE,source_session:"session-id"}){item{id rights_mode}}}`,
        undefined,
        poolEditor,
      );
      expect(changes.mock.calls).toEqual([[poolId]]);
      const savedMemory = record[poolId + "_itemsCreateOne"].item;
      expect(savedMemory.rights_mode).toBe("private");
      const lookup = `{${poolId}_itemsById(id:"${savedMemory.id}"){information type source_session}}`;
      expect((await run(lookup, undefined, agentEditor))[poolId + "_itemsById"]).toMatchObject({
        information: "Use metric units",
        type: "PREFERENCE",
        source_session: "session-id",
      });
      const embedded = (await trx(poolId + "_chunks").first()).content;
      expect(embedded).toContain("Use metric units");
      expect(embedded).not.toContain("session-id");

      // Exercise exactly the minimal mutation used by the pool picker.
      await trx.raw(`CREATE TABLE agents (
        id uuid primary key default gen_random_uuid(), name text, active boolean, memory text,
        memory_config jsonb, created_by int, rights_mode text, "updatedAt" timestamp
      )`);
      await trx.raw("CREATE TABLE users (id int, firstname text, lastname text, email text)");
      const [agent] = await trx("agents")
        .insert({
          name: "Test",
          active: true,
          memory_config: { limit: 3 },
          created_by: user.id,
          rights_mode: "private",
        })
        .returning("*");
      const current = `{ agentById(id:"${agent.id}") { id memory } }`;
      expect((await run(current, undefined, agentEditor)).agentById.memory).toBeNull();
      for (const destination of [poolId, pool2, null]) {
        const assign = `mutation($input:String) {
          agentsUpdateOneById(id:"${agent.id}", input:{memory:$input}) { item {id memory} }
        }`;
        const result = await run(assign, destination, agentEditor);
        expect(result.agentsUpdateOneById.item).toEqual({ id: agent.id, memory: destination });
        const { memoryBases } = await run(
          "{memoryBases { id valid stats { total visible } agents { id } }}",
          undefined,
          agentEditor,
        );
        expect(memoryBases).toEqual(
          expect.arrayContaining([
            {
              id: poolId,
              valid: true,
              stats: { total: 1, visible: 1 },
              agents: destination === poolId ? [{ id: agent.id }] : [],
            },
          ]),
        );
        expect(await trx("agents").where({ id: agent.id }).first()).toMatchObject({
          memory: destination,
          memory_config: { limit: 3 },
          name: "Test",
          active: true,
        });
      }
      const { memoryBases: otherView } = await run(
        "{memoryBases { id stats { visible } }}",
        undefined,
        { ...agentEditor, id: 9 },
      );
      expect(otherView.find((base: any) => base.id === poolId).stats.visible).toEqual(0);

      const network = `{ memoryNetwork(contextId:"${poolId}") { id name type links } }`;
      const second = await run(
        `mutation { ${poolId}_itemsCreateOne(input:{name:"Dimensions",information:"Measure in meters",type:FACT}){item{id}}}`,
        undefined,
        poolEditor,
      );
      const secondId = second[poolId + "_itemsCreateOne"].item.id;
      // The test embedder gives each item the same unit vector. No projection was run.
      await trx(poolId + "_items")
        .where({ id: secondId })
        .update({ createdAt: new Date(Date.now() + 1000) });
      expect((await run(network, undefined, agentEditor)).memoryNetwork).toEqual([
        { id: secondId, name: "Dimensions", type: "FACT", links: [savedMemory.id] },
        { id: savedMemory.id, name: "Formatting", type: "PREFERENCE", links: [] },
      ]);
      for (const who of [
        { ...agentEditor, id: 9 },
        user,
        { ...agentEditor, scope_mode: "agents" },
      ]) {
        expect((await run(network, undefined, who)).memoryNetwork).toEqual([]);
      }
      changes.mockClear();
      await restored.updateItem(
        { id: savedMemory.id, archived: true },
        {} as any,
        undefined,
        undefined,
        false,
        false,
      );
      expect(changes.mock.calls).toEqual([[poolId]]);
      changes.mockClear();
      const remove = `mutation { ${poolId}_itemsRemoveOneById(id:"${secondId}"){id} }`;
      await run(
        `mutation { ${poolId}_itemsDeleteChunks(where:[{id:{eq:"${secondId}"}}]){items} }`,
        undefined,
        admin,
      );
      expect(changes.mock.calls).toEqual([[poolId]]);
      expect((await run(network, undefined, agentEditor)).memoryNetwork).toEqual([
        { id: secondId, name: "Dimensions", type: "FACT", links: [] },
      ]);

      await run(remove, undefined, admin);
      expect(changes.mock.calls).toEqual([[poolId]]); // No chunks left to delete.
      changes.mockClear();

      // Memory tools save through ExuluContext, separately from GraphQL item CRUD.
      const support = worker.contexts.find((context) => context.id === pool2)!;
      const remember = createMemoryTools({
        agent: { ...agent, memory: pool2 },
        context: support,
        user: agentEditor,
      }).find((tool) => tool.id === "memory_remember")!;
      const memory = await remember.tool.execute!(
        {
          title: "Service requests",
          information: "Include a reference number.",
          type: "LESSON",
          whySaved: "Customer preference",
          sessionID: "test-2",
          user: agentEditor,
          exuluConfig: {},
        } as any,
        {} as any,
      );
      expect(memory).toMatchObject({
        type: "memory_saved",
        contextId: pool2,
        rights_mode: "private",
      });
      expect(changes.mock.calls).toEqual([[pool2]]);
      expect(await trx(pool2 + "_items").first()).toMatchObject({
        source_session: "test-2",
        type: "LESSON",
        rights_mode: "private",
      });
      expect(
        await trx(poolId + "_items")
          .where({ id: savedMemory.id })
          .first(),
      ).toBeDefined();
      const { id: source } = await trx(pool2 + "_items").first();
      changes.mockClear();
      // A vector of the wrong width must roll back the delete and publish nothing.
      await expect(
        replaceItemChunks(trx, pool2, source, [{ source, embedding: "[1,0]" }]),
      ).rejects.toThrow();
      expect(await trx(pool2 + "_chunks")).toHaveLength(1);
      expect(changes).not.toHaveBeenCalled();
      await replaceItemChunks(trx, pool2, source, [
        { source, embedding: "[1,0,0]", content: "One", chunk_index: 0 },
        { source, embedding: "[0,1,0]", content: "Two", chunk_index: 1 },
      ]);
      expect(changes.mock.calls).toEqual([[pool2]]);
      changes.mockClear();
      const limited = (limit: number) =>
        run(`mutation { ${pool2}_itemsDeleteChunks(limit:${limit}) {items} }`, undefined, admin);
      await expect(limited(0)).rejects.toThrow(/positive integer/);
      expect(await trx(pool2 + "_chunks")).toHaveLength(2);
      expect(changes).not.toHaveBeenCalled();
      await limited(1);
      expect(await trx(pool2 + "_chunks")).toHaveLength(1);
      expect(changes.mock.calls).toEqual([[pool2]]);
      changes.mockClear();
      await support.deleteAll();
      expect(changes.mock.calls).toEqual([[pool2]]);
      await run(
        `mutation { ${poolId}_itemsRemoveOneById(id:"${savedMemory.id}"){id} }`,
        undefined,
        admin,
      );
      expect(changes.mock.calls).toEqual([[pool2], [poolId]]);
    } finally {
      await server?.stop();
      jest.restoreAllMocks();
      if (previous === undefined) delete process.env.EXULU_USE_LITELLM;
      else process.env.EXULU_USE_LITELLM = previous;
      await trx.rollback();
      await db.destroy();
    }
  },
  30000,
);
