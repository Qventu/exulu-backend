import { extname } from "node:path";
import { randomBytes } from "node:crypto";
import type { Knex } from "knex";
import { z } from "zod";
import type { User } from "@EXULU_TYPES/models/user";
import { RecursiveChunker } from "@SRC/chunking/recursive";
import { SentenceChunker } from "@SRC/chunking/sentence";
import { syncContextTables } from "@SRC/postgres/context-tables";
import { fileKnowledgeBase } from "@SRC/postgres/knowledge-folders";
import {
  hasAgentsWriteAccess,
  hasKnowledgeWriteAccess,
} from "@SRC/graphql/utilities/access-control";
import { fileKinds, knowledgeFileTypes } from "./knowledge-files";
import { checkMemoryBase } from "./memory/memory-base";
import { ExuluContext } from "./context";
import { getChunksTableName, getTableName } from "./table-names";
import { setEmbedderSetting } from "./embedder-settings";
import { hydrateContextEmbedders } from "./hydrate-embedders";

const TABLE = "context_definitions";

// This table deliberately has no generic GraphQL CRUD. Only the
// operations below may change the registry and its physical schema.
export async function ensureContextRegistry(db: Knex) {
  await db.raw(`CREATE TABLE IF NOT EXISTS context_definitions (
    id text PRIMARY KEY, name text NOT NULL, description text NOT NULL,
    fields jsonb NOT NULL, chunker text NOT NULL, created_by integer NOT NULL,
    revision integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await db.raw("ALTER TABLE context_definitions ADD COLUMN IF NOT EXISTS cover smallint");
  await db.raw(
    "CREATE UNIQUE INDEX IF NOT EXISTS context_definitions_name ON context_definitions (lower(name))",
  );
}

// Neither arbitrary ExuluContext options nor executable code cross this boundary.
// Reserve physical, generated, system and synthetic GraphQL fields.
const reserved = new Set([
  "id",
  "name",
  "description",
  "tags",
  "archived",
  "external_id",
  "created_by",
  "ttl",
  "rights_mode",
  "embeddings_updated_at",
  "last_processed_at",
  "textlength",
  "source",
  "chunks_count",
  "createdat",
  "updatedat",
  "created_at",
  "updated_at",
  "fts",
  "field",
  "chunks",
  "rbac",
  "averagerelevance",
  "totalrelevance",
  "items",
  "item",
  "pageinfo",
  "constructor",
  "prototype",
  "then",
  "tableoid",
  "xmin",
  "xmax",
  "cmin",
  "cmax",
  "ctid",
  "password",
  "apikey",
  "guest_password_hash",
  "encrypted",
]);

export const managedFieldTypes = [
  "text",
  "shortText",
  "longText",
  "file",
  "code",
  "enum",
  "date",
  "uuid",
  "markdown",
  "number",
  "decimal",
  "boolean",
  "json",
] as const;
export const chunkerPresets = ["sentence", "recursive"] as const;
const field = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9_]{0,29}$/),
    type: z.enum(managedFieldTypes),
    enumValues: z
      .array(
        z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z][A-Z0-9_]{0,62}$/),
      )
      .min(1)
      .max(100)
      .optional(),
    fileKind: z.enum(fileKinds).optional(),
    index: z.boolean().default(false),
  })
  .strict();
const metadata = z.object({
  cover: z.number().int().min(0).max(5).nullish(),
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(2000).default(""),
});
// Both prefixes are minted exclusively by the server. An ordinary KB with
// fields named "type" and "information" must not acquire Memory permissions.
export const managedContextId = /^(kb|mem)_[a-f0-9]{16}$/;
const definition = metadata.extend({
  id: z.string().regex(managedContextId),
  created_by: z.number().int().positive(),
  revision: z.number().int().positive(),
  fields: z.array(field).min(1).max(32),
  chunker: z.enum(chunkerPresets),
});
type Definition = z.infer<typeof definition>;
export type KnowledgeBaseOptions = {
  models: string[];
  queues: string[];
  defaultQueue: string | null;
};

export class InvalidKnowledgeField extends Error {}
export class StaleKnowledgeBase extends Error {}

export function parseDefinition(raw: unknown): Definition {
  const result = definition.safeParse(raw);
  if (!result.success)
    throw new Error("Invalid knowledge base definition. Check the name, fields and chunker.");
  const data = result.data;
  const seen = new Set(reserved);
  for (const { name, type, index, enumValues, fileKind } of data.fields) {
    if (
      (type === "enum") !== !!enumValues ||
      (enumValues && new Set(enumValues).size !== enumValues.length)
    ) {
      throw new InvalidKnowledgeField(`Field "${name}" needs unique choices for an enum only.`);
    }
    if (fileKind && type !== "file")
      throw new InvalidKnowledgeField("Only file fields accept a file category.");
    if (seen.has(name) || name.endsWith("_s3key")) {
      throw new InvalidKnowledgeField(`Field "${name}" is reserved or already in use.`);
    }
    if (
      index &&
      !["shortText", "number", "decimal", "boolean", "enum", "date", "uuid"].includes(type)
    ) {
      throw new InvalidKnowledgeField(`Field "${name}" cannot be indexed.`);
    }
    seen.add(name);
  }
  if (data.id.startsWith("mem_") && !checkMemoryBase(data).ok)
    throw new InvalidKnowledgeField("Invalid memory pool schema.");
  return data;
}

const definitions = new WeakMap<ExuluContext, Definition>();
export const managedDefinition = (context: ExuluContext) => definitions.get(context);

export const isManagedMemoryPool = (context: ExuluContext) =>
  managedDefinition(context)?.id.startsWith("mem_") === true;

export function canManageBase(user?: User, owner?: number): boolean {
  return (
    !!user &&
    Number.isSafeInteger(Number(user.id)) &&
    Number(user.id) > 0 &&
    user.type !== "api" &&
    user.scope_mode !== "agents" &&
    !user.via_companion &&
    user.role?.name !== "external" &&
    hasKnowledgeWriteAccess(user) &&
    (owner === undefined || Number(user.id) === owner || user.super_admin === true)
  );
}

export function instantiateManagedContext(raw: unknown) {
  const data = parseDefinition(raw);
  // The source conversation id is navigation metadata, never embedding text.
  const textFields = data.fields.filter((f) =>
    data.id.startsWith("mem_")
      ? f.name === "information"
      : ["text", "shortText", "longText", "code", "markdown"].includes(f.type),
  );
  const files = data.fields.filter((f) => f.type === "file");
  const context = new ExuluContext({
    id: data.id,
    name: data.name,
    description: data.description,
    active: true,
    sources: [],
    fields: data.fields.map((f) => ({
      ...f,
      editable: true,
      ...(f.type === "file" && { allowedFileTypes: knowledgeFileTypes[f.fileKind ?? "documents"] }),
    })),
    configuration: {
      calculateVectors: "always",
      defaultRightsMode: "private",
      languages: ["english", "german"],
    },
    chunker: async (item, chunkSize, { storage }) => {
      const parts = [item.name, item.description, ...textFields.map((f) => item[f.name])];
      let hasDocument = false;
      for (const file of files) {
        const key = item[file.name + "_s3key"];
        if (typeof key === "string" && key) {
          hasDocument ||= knowledgeFileTypes.documents.some(
            (ext) => ext === extname(key).toLowerCase(),
          );
          parts.push(await storage.readKnowledgeFile(key, file.fileKind ?? "documents"));
        }
      }
      // Indexing a filename alone would mark an empty scan as searchable.
      // An explicit note or a second readable document can supply the text.
      if (hasDocument && !parts.slice(1).some((value) => typeof value === "string" && value.trim()))
        return { item, chunks: [] };
      const body = parts.filter((value) => typeof value === "string" && value.trim()).join("\n\n");
      if (!body) return { item, chunks: [] };
      const split =
        data.chunker === "recursive"
          ? await RecursiveChunker.create({ chunkSize, retainHeaders: true })
          : await SentenceChunker.create({ chunkSize });
      const chunks = (await split(body))
        .map((chunk) => chunk.text.trim())
        .filter(Boolean)
        .map((content, index) => ({ content, index }));
      return { item, chunks };
    },
  });
  definitions.set(context, data);
  return context;
}

export class KnowledgeBaseNameTaken extends Error {}

function assertFreeName(contexts: ExuluContext[], name: string) {
  if (contexts.some((c) => c.name.trim().toLowerCase() === name.toLowerCase())) {
    throw new KnowledgeBaseNameTaken("Knowledge base name already in use.");
  }
}

function assertFreeId(code: ExuluContext[], id: string) {
  if (code.some((c) => getTableName(c.id) === getTableName(id))) {
    throw new Error(`Knowledge base "${id}" conflicts with a context defined in code.`);
  }
}

export async function loadManagedContexts(db: Knex, code: ExuluContext[]) {
  const rows = await db(TABLE).select("*").orderBy("id");
  const contexts: ExuluContext[] = [];
  for (const row of rows) {
    const context = instantiateManagedContext(row);
    assertFreeId(code, context.id);
    contexts.push(context);
  }
  return contexts;
}

const createInput = metadata
  .extend({
    folderId: z.string().uuid().optional(),
    fields: z.array(field).max(31).default([]),
    chunker: z.enum(chunkerPresets).default("sentence"),
    model: z.string().optional(),
    queue: z.string().nullable().optional(),
  })
  .strict();
export const defaultMemoryTypes = [
  "FACT",
  "PREFERENCE",
  "INSTRUCTION",
  "DECISION",
  "FEEDBACK",
  "OTHER",
];
const memoryInput = createInput
  .pick({
    name: true,
    description: true,
    model: true,
    queue: true,
  })
  .extend({ types: field.shape.enumValues.default(defaultMemoryTypes) })
  .strict();

const updateInput = metadata
  .extend({
    id: z.string().regex(/^kb_[a-f0-9]{16}$/),
    revision: definition.shape.revision,
    addFields: z.array(field).max(31).default([]),
  })
  .strict();

export async function createKnowledgeBase(
  db: Knex,
  contexts: ExuluContext[],
  user: User,
  input: unknown,
  options: KnowledgeBaseOptions,
) {
  if (!canManageBase(user))
    throw new Error("You do not have permission to create knowledge bases.");
  const parsed = createInput.safeParse(input);
  if (!parsed.success) throw new Error("Invalid knowledge base name, fields or search settings.");
  return provisionContext(db, contexts, user, parsed.data, options, "kb");
}

export async function createMemoryPool(
  db: Knex,
  contexts: ExuluContext[],
  user: User,
  input: unknown,
  options: KnowledgeBaseOptions,
) {
  if (!canManageBase(user) || !hasAgentsWriteAccess(user))
    throw new Error("You do not have permission to create memory pools.");
  const parsed = memoryInput.safeParse(input);
  if (!parsed.success) throw new InvalidKnowledgeField("Invalid memory pool name or categories.");
  const { types, ...metadata } = parsed.data;
  return provisionContext(
    db,
    contexts,
    user,
    {
      ...metadata,
      chunker: "sentence",
      fields: [
        { name: "information", type: "longText", index: false },
        { name: "type", type: "enum", enumValues: types, index: true },
        { name: "source_session", type: "text", index: false },
      ],
    },
    options,
    "mem",
  );
}

async function provisionContext(
  db: Knex,
  contexts: ExuluContext[],
  user: User,
  input: z.infer<typeof createInput>,
  options: KnowledgeBaseOptions,
  kind: "kb" | "mem",
) {
  const {
    name,
    description,
    fields,
    chunker,
    model = options.models[0],
    queue = options.defaultQueue,
  } = input;
  if (!model || !options.models.includes(model))
    throw new Error("Choose a configured embedding model.");
  if (queue !== null && !options.queues.includes(queue))
    throw new Error("Unknown processing queue.");

  // Short, immutable, server-generated identifiers leave room for every
  // generated index suffix within PostgreSQL's 63-byte limit.
  const id = kind + "_" + randomBytes(8).toString("hex");
  assertFreeId(contexts, id);
  assertFreeName(contexts, name);
  const context = instantiateManagedContext({
    id,
    name,
    description,
    cover: input.cover,
    created_by: Number(user.id),
    revision: 1,
    chunker,
    fields: kind === "mem" ? fields : [{ name: "content", type: "markdown" }, ...fields],
  });
  const row = managedDefinition(context)!;
  await db.transaction(async (trx) => {
    if (
      (await trx.schema.hasTable(getTableName(id))) ||
      (await trx.schema.hasTable(getChunksTableName(id)))
    ) {
      throw new Error("Knowledge base storage already exists.");
    }
    await trx(TABLE).insert({ ...row, fields: JSON.stringify(row.fields) });
    if (input.folderId) await fileKnowledgeBase(trx, user, id, input.folderId);
    await setEmbedderSetting(id, model, queue, trx);
    context.embedder = { model }; // DDL only. Runtime instances hydrate from the setting.
    await syncContextTables(trx, context, true);
  });
  return id;
}

export async function updateKnowledgeBase(
  db: Knex,
  code: ExuluContext[],
  user: User,
  input: unknown,
) {
  if (!canManageBase(user)) throw new Error("You do not have permission to edit knowledge bases.");
  const parsed = updateInput.safeParse(input);
  if (!parsed.success) throw new Error("Invalid knowledge base update.");
  const { id, revision, name, description, addFields } = parsed.data;
  assertFreeId(code, id);
  assertFreeName(code, name);
  await db.transaction(async (trx) => {
    const row = await trx(TABLE).where({ id }).forUpdate().first();
    if (!row || !canManageBase(user, row.created_by))
      throw new Error("You cannot edit this knowledge base.");
    if (row.revision !== revision)
      throw new StaleKnowledgeBase("This knowledge base changed. Reload before editing.");
    const context = instantiateManagedContext({
      ...row,
      cover: parsed.data.cover ?? row.cover,
      name,
      description,
      fields: [...row.fields, ...addFields],
      revision: revision + 1,
    });
    if (addFields.length) {
      if (!(await trx.schema.hasTable(getTableName(id))))
        throw new Error("Knowledge base storage is missing.");
      await syncContextTables(trx, context, true, addFields);
    }
    await trx(TABLE)
      .where({ id })
      .update({
        name,
        description,
        cover: parsed.data.cover ?? row.cover,
        fields: JSON.stringify(managedDefinition(context)!.fields),
        revision: revision + 1,
        updated_at: trx.fn.now(),
      });
  });
  return id;
}

/** One registry per process. HTTP, workers, MCP and the SDK share the same
 * array. A schema generation captures its own snapshot for in-flight calls. */
export class ContextRegistry {
  readonly contexts: ExuluContext[];
  private revision = 0;
  private pending?: Promise<void>;
  private available = false;
  onChange?: (next: ExuluContext[]) => Promise<void>;

  constructor(readonly code: ExuluContext[]) {
    this.contexts = [...code];
  }

  get enabled() {
    return this.available;
  }

  async initialize(db: Knex) {
    this.available = await db.schema.hasTable(TABLE);
    await this.refresh(db);
  }

  async refresh(db: Knex) {
    if (!this.available) return;
    // Each insert or edit strictly increases the sum. A job that arrives
    // just after a commit must not reuse a check started before the commit.
    const row = await db(TABLE).sum({ revision: "revision" }).first();
    const revision = Number(row?.revision ?? 0);
    // Coalesce expensive reloads and serialize publication across callers.
    while (revision > this.revision) {
      await (this.pending ??= this.reload(db, revision).finally(() => {
        this.pending = undefined;
      }));
    }
  }

  private async reload(db: Knex, revision: number) {
    const managed = await loadManagedContexts(db, this.code);
    await hydrateContextEmbedders(managed);
    const next = [...this.code, ...managed];
    await this.onChange?.(next);
    this.contexts.splice(0, this.contexts.length, ...next);
    this.revision = revision;
  }
}
