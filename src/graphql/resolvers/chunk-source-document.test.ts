import knex from "knex";
import {
  chunkSourceDocument,
  chunkWithItemQuery,
  fileKeyColumns,
  pickSourceDocumentKey,
} from "./chunk-source-document";

const db = knex({ client: "pg" });
const table = { name: { plural: "manuals_items", singular: "manuals_item" }, RBAC: true, type: "items", fields: [] } as any;
const reader = { id: 8, role: { id: "role-1" } } as any;

describe("chunkWithItemQuery — a chunk is only readable with its item", () => {
  it("narrows a regular user to public, own and shared items", () => {
    const { sql } = chunkWithItemQuery(db, table, "manuals", reader, "c1").toSQL();
    expect(sql).toContain('"items"."rights_mode"');
    expect(sql).toContain('"items"."created_by"');
    expect(sql).toContain("rbac.target_resource_id = items.id");
    expect(sql).toContain('inner join "manuals_items" as "items"');
  });

  it("leaves a super admin unrestricted", () => {
    const { sql } = chunkWithItemQuery(db, table, "manuals", { id: 1, super_admin: true } as any, "c1").toSQL();
    expect(sql).not.toContain("rights_mode");
  });

  it("selects the requested file columns of the item", () => {
    const { sql } = chunkWithItemQuery(db, table, "manuals", reader, "c1", ["document_s3key"]).toSQL();
    expect(sql).toContain('"items"."document_s3key" as "item_file_document_s3key"');
  });
});

describe("fileKeyColumns", () => {
  it("maps file fields to their _s3key column and ignores other fields", () => {
    expect(
      fileKeyColumns([
        { name: "document", type: "file" },
        { name: "scan_s3key", type: "file" },
        { name: "title", type: "text" },
      ]),
    ).toEqual(["document_s3key", "scan_s3key"]);
    expect(fileKeyColumns(undefined)).toEqual([]);
  });
});

describe("pickSourceDocumentKey — only a key the item itself stores", () => {
  const stored = ["files/user_3/a.pdf", null, ""];

  it("takes the pdf entry, else the document entry", () => {
    expect(pickSourceDocumentKey({ pdf: "files/user_3/a.pdf" }, stored)).toBe("files/user_3/a.pdf");
    expect(pickSourceDocumentKey({ document: "files/user_3/a.pdf" }, stored)).toBe("files/user_3/a.pdf");
  });

  it("refuses a key from the metadata that the item does not store", () => {
    expect(pickSourceDocumentKey({ pdf: "files/user_9/private.pdf" }, stored)).toBeUndefined();
  });

  it("returns nothing for missing or malformed metadata", () => {
    expect(pickSourceDocumentKey(null, stored)).toBeUndefined();
    expect(pickSourceDocumentKey({ pdf: 4 }, stored)).toBeUndefined();
    expect(pickSourceDocumentKey({ pdf: "" }, stored)).toBeUndefined();
  });
});

describe("chunkSourceDocument", () => {
  const context = { id: "manuals", fields: [{ name: "document", type: "file" }] };
  // Stands in for knex: whatever is chained, `.first()` resolves to `row`.
  const fakeDb = (row: unknown) => {
    const builder: any = new Proxy(function () {}, {
      get: (_t, prop) => (prop === "first" ? () => Promise.resolve(row) : prop === "raw" ? () => "raw" : () => builder),
      apply: () => builder,
    });
    return builder;
  };
  const sign = jest.fn(async (bucket: string, key: string) => `signed:${bucket}:${key}`);
  const run = (row: unknown, extra: Record<string, unknown> = {}) =>
    chunkSourceDocument({ db: fakeDb(row), table, context, user: reader, chunkId: "c1", sign, ...extra } as any);

  beforeEach(() => sign.mockClear());

  it("signs another user's upload for a caller who may read the item", async () => {
    const key = "files/user_3/manual.pdf";
    await expect(
      run({ chunk_metadata: { pdf: key, page: "4" }, item_file_document_s3key: key }),
    ).resolves.toEqual({ url: "signed:files:user_3/manual.pdf", filename: "manual.pdf", page: 4 });
  });

  it("returns null when the item is not readable (no row)", async () => {
    await expect(run(undefined)).resolves.toBeNull();
    expect(sign).not.toHaveBeenCalled();
  });

  it("returns null when the chunk names no document of the item", async () => {
    await expect(
      run({ chunk_metadata: { pdf: "files/user_9/other.pdf" }, item_file_document_s3key: "files/user_3/manual.pdf" }),
    ).resolves.toBeNull();
    await expect(run({ chunk_metadata: {}, item_file_document_s3key: "files/user_3/manual.pdf" })).resolves.toBeNull();
    expect(sign).not.toHaveBeenCalled();
  });

  it("never signs project files or the derived store", async () => {
    for (const key of ["files/projects/p1/a.pdf", "files/derived/content/x/y.md"]) {
      await expect(run({ chunk_metadata: { pdf: key }, item_file_document_s3key: key })).resolves.toBeNull();
    }
    expect(sign).not.toHaveBeenCalled();
  });

  it("returns null for a context without file fields", async () => {
    await expect(
      chunkSourceDocument({ db: fakeDb({}), table, context: { id: "notes", fields: [] }, user: reader, chunkId: "c1", sign } as any),
    ).resolves.toBeNull();
  });
});
