import { assertItemFileKeysReadable, unreadableFileKeyColumns } from "./item-file-keys";
import { asKeyIdentity } from "@SRC/auth/key-identity";

const user = { id: 8 };

describe("unreadableFileKeyColumns", () => {
  it("accepts the caller's own uploads and shared files", () => {
    expect(
      unreadableFileKeyColumns(
        { document_s3key: "files/user_8/a.pdf", scan_s3key: "files/global/b.pdf", name: "files/user_3/x" },
        user,
      ),
    ).toEqual([]);
  });

  it("flags another user's upload, the api upload folder, project files and the derived store", () => {
    expect(
      unreadableFileKeyColumns(
        {
          a_s3key: "files/user_3/a.pdf",
          b_s3key: "files/user_api/b.pdf",
          c_s3key: "files/projects/p1/c.pdf",
          d_s3key: "files/derived/content/x/y.md",
          e_s3key: "no-bucket",
        },
        user,
      ),
    ).toEqual(["a_s3key", "b_s3key", "c_s3key", "d_s3key", "e_s3key"]);
  });

  it("lets super-admin people attach any upload; keys attach their own", () => {
    const input = { a_s3key: "files/user_3/a.pdf" };
    expect(unreadableFileKeyColumns(input, { id: 1, super_admin: true })).toEqual([]);
    // A key stored as super admin authenticates as an ordinary key (asKeyIdentity).
    expect(unreadableFileKeyColumns(input, asKeyIdentity({ id: 2, type: "api", super_admin: true }))).toEqual(["a_s3key"]);
    // A key attaches its own uploads (user_api/), not a person's.
    expect(unreadableFileKeyColumns(input, { id: 2, type: "api" })).toEqual(["a_s3key"]);
    expect(unreadableFileKeyColumns({ a_s3key: "files/user_api/a.pdf" }, { id: 2, type: "api" })).toEqual([]);
  });

  it("ignores empty and cleared file fields", () => {
    expect(unreadableFileKeyColumns({ a_s3key: "", b_s3key: null }, user)).toEqual([]);
  });
});

describe("assertItemFileKeysReadable", () => {
  it("does not read the stored item when every key is readable", async () => {
    const loadExisting = jest.fn();
    await assertItemFileKeysReadable({ input: { a_s3key: "files/user_8/a.pdf" }, user, loadExisting });
    expect(loadExisting).not.toHaveBeenCalled();
  });

  it("keeps a key the item already stores, so saving an item uploaded by someone else works", async () => {
    await expect(
      assertItemFileKeysReadable({
        input: { a_s3key: "files/user_3/a.pdf" },
        user,
        loadExisting: async () => ({ a_s3key: "files/user_3/a.pdf" }),
      }),
    ).resolves.toBeUndefined();
  });

  it("refuses to attach another user's upload to a new or different item", async () => {
    for (const existing of [null, { a_s3key: "files/user_8/old.pdf" }]) {
      await expect(
        assertItemFileKeysReadable({
          input: { a_s3key: "files/user_3/a.pdf" },
          user,
          loadExisting: async () => existing,
        }),
      ).rejects.toThrow("a_s3key");
    }
  });
});
