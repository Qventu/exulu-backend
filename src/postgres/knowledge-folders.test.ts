import knex from "knex";
import type { User } from "@EXULU_TYPES/models/user";
import { ensureFolderTree, fileKnowledgeBase } from "./knowledge-folders";

const url = process.env.EXULU_KB_TEST_URL;
const admin = { super_admin: true } as User;

it("reserves shared organization for super admins with direct Knowledge access", async () => {
  for (const user of [
    { role: { knowledge: "write" } },
    { super_admin: true, scope_mode: "agents" },
  ]) {
    await expect(
      fileKnowledgeBase(jest.fn() as never, user as User, "guide", null),
    ).rejects.toThrow("super admins");
  }
});

(url ? it : it.skip)(
  "migrates flat folders, prevents cycles and moves bases without losing other memberships",
  async () => {
    const db = knex({ client: "pg", connection: url });
    const trx = await db.transaction();
    try {
      await trx.raw("CREATE SCHEMA folder_test");
      await trx.raw("SET LOCAL search_path = folder_test, public");
      await trx.raw(
        `CREATE TABLE context_folders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_ids jsonb DEFAULT '[]', "updatedAt" timestamp)`,
      );
      const [root] = await trx("context_folders")
        .insert({ context_ids: '["guide","other"]' })
        .returning("id");
      await ensureFolderTree(trx);
      await ensureFolderTree(trx);
      const [child] = await trx("context_folders").insert({ parent_id: root.id }).returning("id");
      const [leaf] = await trx("context_folders").insert({ parent_id: child.id }).returning("id");
      for (const parent_id of [root.id, leaf.id]) {
        await expect(
          trx.transaction((t) => t("context_folders").where({ id: root.id }).update({ parent_id })),
        ).rejects.toMatchObject({ code: "23514" });
      }
      await expect(
        trx.transaction((t) =>
          t("context_folders")
            .where({ id: root.id })
            .update({ parent_id: "00000000-0000-0000-0000-000000000001" }),
        ),
      ).rejects.toMatchObject({ code: "23503" });
      const get = (id: string) => trx("context_folders").where({ id }).first();
      await fileKnowledgeBase(trx, admin, "guide", leaf.id);
      await fileKnowledgeBase(trx, admin, "guide", leaf.id);
      await expect(fileKnowledgeBase(trx, admin, "guide", "missing")).rejects.toThrow(
        "no longer exists",
      );
      expect((await get(root.id)).context_ids).toEqual(["other"]);
      expect((await get(leaf.id)).context_ids).toEqual(["guide"]);
      await trx("context_folders").where({ id: child.id }).delete();
      expect((await get(leaf.id)).parent_id).toBeNull();
      expect((await get(leaf.id)).context_ids).toEqual(["guide"]);
      await fileKnowledgeBase(trx, admin, "guide", null);
      expect((await get(leaf.id)).context_ids).toEqual([]);
    } finally {
      await trx.rollback();
      await db.destroy();
    }
  },
);
