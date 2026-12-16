import { isMemoryWorkspace } from "@SRC/graphql/knowledge-access";
import { SentenceChunker } from "@SRC/chunking/sentence";
import { RecursiveChunker } from "@SRC/chunking/recursive";
import * as models from "./litellm/parse-embedding-models";
import { exuluApp } from "./app/singleton";
import { knowledgeBaseOptions, managementFor } from "@SRC/graphql/managed-contexts";
import {
  canManageBase,
  createKnowledgeBase,
  instantiateManagedContext,
  parseDefinition,
  updateKnowledgeBase,
} from "./managed-contexts";

const owner = { id: 8, role: { knowledge: "write" } } as any;
const row = {
  id: "kb_0000000000001234",
  name: "Guide",
  description: "",
  created_by: 8,
  revision: 1,
  chunker: "sentence",
  fields: [{ name: "content", type: "markdown" }],
};
const options = { models: ["model"], queues: ["embed"], defaultQueue: null };

afterEach(() => jest.restoreAllMocks());

describe("managed contexts", () => {
  it("only gives Memory permissions to explicitly provisioned pools", async () => {
    const id = "mem_0000000000001234";
    const fields = [
      { name: "information", type: "longText" },
      { name: "type", type: "enum", enumValues: ["NOTE"] },
    ];
    expect(
      isMemoryWorkspace(instantiateManagedContext({ ...row, fields: [...row.fields, ...fields] })),
    ).toBe(false);
    expect(isMemoryWorkspace(instantiateManagedContext({ ...row, id, fields }))).toBe(true);
    expect(() => instantiateManagedContext({ ...row, id })).toThrow("Invalid memory pool schema");
    await expect(updateKnowledgeBase({} as any, [], owner, { ...row, id })).rejects.toThrow();
  });

  it.each([
    "name",
    "rights_mode",
    "fts",
    "field",
    "tableoid",
    "chunks",
    "constructor",
    "__schema",
    "file_s3key",
    "foo);",
    "x".repeat(31),
    "1bad",
    "MixedCase",
  ])("rejects invalid or reserved column %s", (name) => {
    expect(() => parseDefinition({ ...row, fields: [{ name, type: "text" }] })).toThrow();
  });

  it("rejects duplicate names, unknown types, executable options and unbounded indexes", () => {
    for (const field of [
      { name: "content", type: "number" },
      { name: "price", type: "custom" },
      { name: "price", type: "number", default: "raw" },
      { name: "body", type: "text", index: true },
      { name: "status", type: "enum" },
      { name: "status", type: "enum", enumValues: ["Draft", "DRAFT"] },
      { name: "status", type: "enum", enumValues: ["__proto__"] },
      { name: "status", type: "enum", enumValues: ["a } b"] },
      { name: "status", type: "text", enumValues: ["foo"] },
      { name: "attachment", type: "file", fileKind: "unknown" },
      { name: "title", type: "text", fileKind: "all" },
    ]) {
      expect(() => parseDefinition({ ...row, fields: [...row.fields, field] })).toThrow();
    }
    expect(() => parseDefinition({ ...row, chunker: "custom" })).toThrow();
    expect(() => parseDefinition({ ...row, id: "transcriptions" })).toThrow();
  });

  it("limits definition management to internal Knowledge editors, then owner or admin", () => {
    expect(canManageBase(owner)).toBe(true);
    expect(canManageBase({ ...owner, id: "8" }, 8)).toBe(true);
    for (const user of [
      undefined,
      { id: 4, role: { agents: "write" } },
      { id: 4, role: { agents: "write", knowledge: "read" } },
      { ...owner, type: "api" },
      { ...owner, via_companion: true },
      { ...owner, scope_mode: "agents" },
      { ...owner, role: { knowledge: "write", name: "external" } },
    ])
      expect(canManageBase(user as any)).toBe(false);
    const context = instantiateManagedContext(row);
    expect(managementFor(context, owner)).toEqual({
      canEdit: true,
      chunker: "sentence",
      revision: 1,
    });
    expect(managementFor(context, { ...owner, id: 9 })?.canEdit).toBe(false);
    expect(managementFor(context, { id: 9, super_admin: true } as any)?.canEdit).toBe(true);
  });

  it("refuses arbitrary model, queue, source and destructive edits before DDL", async () => {
    const db = { transaction: jest.fn() } as any;
    for (const input of [
      { queue: "import" },
      { model: "missing" },
      { sources: [] },
      { id: "legacy" },
    ]) {
      await expect(
        createKnowledgeBase(db, [], owner, { name: "Base", ...input }, options),
      ).rejects.toThrow();
    }
    await expect(
      updateKnowledgeBase(db, [], owner, {
        id: row.id,
        name: "Rename",
        description: "",
        revision: 1,
        fields: [],
      }),
    ).rejects.toThrow();
    await expect(
      updateKnowledgeBase(db, [{ id: row.id.toUpperCase() } as any], owner, {
        id: row.id,
        name: "Rename",
        description: "",
        revision: 1,
      }),
    ).rejects.toThrow(/defined in code/);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it.each(["sentence", "recursive"])(
    "uses %s on text only, with the embedding model's budget",
    async (chunker) => {
      const split = jest.fn(async (body) => [{ text: " " }, { text: body }]);
      const sentence = jest.spyOn(SentenceChunker, "create").mockResolvedValue(split as any);
      const recursive = jest.spyOn(RecursiveChunker, "create").mockResolvedValue(split as any);
      const context = instantiateManagedContext({
        ...row,
        chunker,
        fields: [
          ...row.fields,
          { name: "summary", type: "shortText" },
          { name: "metadata", type: "json" },
        ],
      });
      const item = {
        id: "id",
        name: "Name",
        description: "Intro",
        content: "Body",
        summary: "End",
        metadata: "secret",
        rights_mode: "private",
      };
      const result = await context.chunker!(item, 256, {} as any);
      expect(chunker === "sentence" ? sentence : recursive).toHaveBeenCalledWith(
        expect.objectContaining({ chunkSize: 256 }),
      );
      expect(result.chunks).toEqual([{ content: "Name\n\nIntro\n\nBody\n\nEnd", index: 0 }]);
      expect(context.configuration.calculateVectors).toBe("always");
      expect(context.sources).toEqual([]);
    },
  );

  it("only offers compatible models and application queues, with an embedding queue or inline by default", async () => {
    const previous = process.env.EXULU_USE_LITELLM;
    try {
      process.env.EXULU_USE_LITELLM = "true";
      jest.spyOn(models, "parseEmbeddingModels").mockReturnValue([
        { model_name: "too_big", dimensionality: 3072 },
        { model_name: "embed", dimensionality: 1024 },
      ] as any);
      const queue = { queue: { name: "documents" } };
      jest.spyOn(exuluApp, "get").mockReturnValue({
        queues: () => [{ queue: { name: "import" } }, queue],
      } as any);
      expect((await knowledgeBaseOptions([], owner)).queues).toEqual([]);
      expect(await knowledgeBaseOptions([], { ...owner, super_admin: true })).toMatchObject({
        models: ["embed"],
        queues: ["documents"],
        defaultQueue: null,
      });
      const ctx = { embedder: { queue: Promise.resolve(queue) } } as any;
      expect(await knowledgeBaseOptions([ctx], owner)).toMatchObject({
        queues: ["documents"],
        defaultQueue: "documents",
      });
    } finally {
      if (previous === undefined) delete process.env.EXULU_USE_LITELLM;
      else process.env.EXULU_USE_LITELLM = previous;
    }
  });
});

it("does not mark a title-only scan searchable when extraction found no text", async () => {
  const context = instantiateManagedContext({
    ...row,
    fields: [...row.fields, { type: "file", name: "guide" }],
  });
  const result = await context.chunker!(
    { id: "x", name: "Guide", guide_s3key: "global/Guide.PDF" },
    64,
    { storage: { readKnowledgeFile: async () => "   " } } as any,
  );
  expect(result.chunks).toHaveLength(0);
});
