/**
 * artifacts.read(name) — a tool reads a shared artifact as the calling user,
 * and the read is recorded as "used by". No Postgres, no storage.
 */
import { ArtifactReadError, buildToolArtifacts, type ArtifactReaderDeps } from "./artifact-reader";

type Row = Record<string, any>;
const NOW = new Date("2026-12-01T10:00:00.000Z");
const TOOL = { id: "mv_pitch_export_excel", name: "Excel export" };

function setup(row: Row | undefined, over: Partial<ArtifactReaderDeps> = {}) {
  const updates: Row[] = [];
  const db = (_table: string) => ({
    where: (_cond: Row) => ({
      first: async () => row,
      update: async (patch: Row) => { updates.push(patch); },
    }),
  });
  const deps: ArtifactReaderDeps = {
    getDb: async () => db as any,
    getBytes: jest.fn(async () => Buffer.from("PK")),
    mayRead: jest.fn(async () => true),
    now: () => NOW,
    ...over,
  };
  const reader = (user: Row | undefined) => buildToolArtifacts(deps, { user: user as any, tool: TOOL });
  return { deps, updates, reader };
}

const row = (over: Row = {}): Row => ({
  id: "a1", name: "pitch-vorlage-excel", s3key: "imp/user_7/u1-_EXULU_vorlage.xlsx",
  content_type: "x/y", auth_mode: "regular", rights_mode: "private", created_by: 7, ...over,
});

const code = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { return e instanceof ArtifactReadError ? e.code : `other: ${String(e)}`; }
  return "no error";
};

describe("artifacts.read", () => {
  it("returns the current file and records the tool as a user of the artifact", async () => {
    const { reader, updates, deps } = setup(row());
    const file = await reader({ id: 7 }).read("pitch-vorlage-excel");
    expect(file).toMatchObject({ name: "pitch-vorlage-excel", filename: "vorlage.xlsx", contentType: "x/y" });
    expect(Buffer.from(file.bytes).toString()).toBe("PK");
    expect(deps.getBytes).toHaveBeenCalledWith("imp/user_7/u1-_EXULU_vorlage.xlsx");
    expect(updates).toHaveLength(1);
    // jsonb written as a string; "last modified" is not touched by a read.
    expect(JSON.parse(updates[0]!.used_by)).toEqual([{ type: "tool", ...TOOL, at: NOW.toISOString() }]);
    expect(Object.keys(updates[0]!)).toEqual(["used_by"]);
  });

  it("does not write again for a use recorded earlier today", async () => {
    const known = [{ type: "tool", ...TOOL, at: "2026-12-01T08:00:00.000Z" }];
    const { reader, updates } = setup(row({ used_by: known }));
    await reader({ id: 7 }).read("pitch-vorlage-excel");
    expect(updates).toEqual([]);
  });

  it("checks a regular share against the calling user", async () => {
    const { reader, deps, updates } = setup(row(), { mayRead: jest.fn(async () => false) });
    expect(await code(reader({ id: 9 }).read("pitch-vorlage-excel"))).toBe("forbidden");
    expect(deps.getBytes).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it("reads a public share for anyone, a password share only for someone who manages it", async () => {
    const open = setup(row({ auth_mode: "public", rights_mode: "public" }));
    await expect(open.reader(undefined).read("x")).resolves.toBeDefined();
    expect(open.deps.mayRead).not.toHaveBeenCalled();

    const locked = setup(row({ auth_mode: "password", rights_mode: "public" }));
    expect(await code(locked.reader({ id: 9 }).read("x"))).toBe("forbidden");
    await expect(locked.reader({ id: 7 }).read("x")).resolves.toBeDefined();
    await expect(locked.reader({ id: 1, super_admin: true }).read("x")).resolves.toBeDefined();
  });

  it("refuses a regular share without a user", async () => {
    const { reader, deps } = setup(row());
    expect(await code(reader(undefined).read("x"))).toBe("forbidden");
    expect(deps.mayRead).not.toHaveBeenCalled();
  });

  it("names the three ways a file can be unavailable", async () => {
    expect(await code(setup(undefined).reader({ id: 7 }).read("nope"))).toBe("not_found");
    expect(await code(setup(row({ expires_at: "2026-11-30T00:00:00.000Z" })).reader({ id: 7 }).read("x"))).toBe("expired");
    const gone = setup(row(), { getBytes: async () => { throw Object.assign(new Error("gone"), { name: "NoSuchKey" }); } });
    expect(await code(gone.reader({ id: 7 }).read("x"))).toBe("missing_file");
  });

  it("still returns the file when recording the use fails", async () => {
    const broken = (_table: string) => ({
      where: () => ({ first: async () => row(), update: async () => { throw new Error("db down"); } }),
    });
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const { reader } = setup(row(), { getDb: async () => broken as any });
    await expect(reader({ id: 7 }).read("x")).resolves.toMatchObject({ filename: "vorlage.xlsx" });
    spy.mockRestore();
  });
});
