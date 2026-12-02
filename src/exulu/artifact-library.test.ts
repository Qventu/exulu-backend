/**
 * The rules of the artifact library (artifact-library.ts): what a caller may
 * set, how the version list moves, how opens and uses are counted. Pure.
 */
import {
  MAX_OLDER_VERSIONS,
  MAX_USED_BY,
  OPENS_KEPT_DAYS,
  detailsOf,
  isPreviewRequest,
  normalizeTags,
  opensAfterOpen,
  opensInLastDays,
  personName,
  personRef,
  planDetails,
  planRestore,
  readOpens,
  readTags,
  readUsedBy,
  readVersions,
  usedByAfterUse,
  userIdOf,
  versionsAfterReplace,
} from "./artifact-library";

const NOW = new Date("2026-12-01T10:00:00.000Z");

describe("planDetails", () => {
  it("leaves absent fields out of the patch", () => {
    expect(planDetails({}, NOW)).toEqual({ ok: true, patch: {} });
    expect(planDetails({ title: "Pitch Matrix" }, NOW)).toEqual({ ok: true, patch: { title: "Pitch Matrix" } });
  });

  it("trims text and turns empty or null into null", () => {
    const result = planDetails({ title: "  Vorlage  ", description: "", collection: null }, NOW);
    expect(result).toEqual({ ok: true, patch: { title: "Vorlage", description: null, collection: null } });
  });

  it("refuses text that is too long or not text", () => {
    expect(planDetails({ title: "x".repeat(121) }, NOW)).toMatchObject({ ok: false });
    expect(planDetails({ description: "x".repeat(501) }, NOW)).toMatchObject({ ok: false });
    expect(planDetails({ collection: "x".repeat(81) }, NOW)).toMatchObject({ ok: false });
    expect(planDetails({ title: 5 }, NOW)).toMatchObject({ ok: false });
  });

  it("normalises tags and enforces count and length", () => {
    expect(planDetails({ tags: [" SEA ", "sea", "Pitch  Matrix", ""] }, NOW)).toEqual({
      ok: true,
      patch: { tags: ["sea", "pitch matrix"] },
    });
    expect(planDetails({ tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }, NOW)).toMatchObject({ ok: false });
    expect(planDetails({ tags: ["x".repeat(41)] }, NOW)).toMatchObject({ ok: false });
    expect(planDetails({ tags: "sea" }, NOW)).toMatchObject({ ok: false });
    expect(planDetails({ tags: ["a", 1] }, NOW)).toMatchObject({ ok: false });
  });

  it("accepts only the known explicit kinds, or null to derive again", () => {
    expect(planDetails({ kind: "template" }, NOW)).toEqual({ ok: true, patch: { kind: "template" } });
    expect(planDetails({ kind: null }, NOW)).toEqual({ ok: true, patch: { kind: null } });
    expect(planDetails({ kind: "app" }, NOW)).toMatchObject({ ok: false });
    expect(planDetails({ kind: 1 }, NOW)).toMatchObject({ ok: false });
  });

  it("archives with a timestamp and unarchives with null", () => {
    expect(planDetails({ archived: true }, NOW)).toEqual({ ok: true, patch: { archived_at: NOW } });
    expect(planDetails({ archived: false }, NOW)).toEqual({ ok: true, patch: { archived_at: null } });
    expect(planDetails({ archived: "yes" }, NOW)).toMatchObject({ ok: false });
  });
});

describe("detailsOf and the readers", () => {
  it("reports a row that never had the columns as empty", () => {
    expect(detailsOf({})).toEqual({
      title: null, description: null, tags: [], collection: null, kind: null, archived_at: null,
    });
  });

  it("survives every wrong shape a jsonb column can hold", () => {
    // `{}` is what an unstringified `[]` becomes in jsonb (see readAgentSlots).
    for (const broken of [null, undefined, {}, "{}", "not json", 5, [1, null, {}]]) {
      expect(readTags(broken)).toEqual([]);
      expect(readVersions(broken)).toEqual([]);
      expect(readUsedBy(broken)).toEqual([]);
    }
    for (const broken of [null, undefined, [], "[]", "not json", 5]) expect(readOpens(broken)).toEqual({});
  });

  it("reads a double-stringified column", () => {
    expect(readTags(JSON.stringify(["A", "b"]))).toEqual(["a", "b"]);
    expect(readOpens(JSON.stringify({ "2026-12-01": 2, bogus: 3, "2026-11-30": -1 }))).toEqual({ "2026-12-01": 2 });
  });

  it("normalizeTags keeps the first spelling's position", () => {
    expect(normalizeTags(["B", "a", "b"])).toEqual(["b", "a"]);
  });
});

describe("versions", () => {
  const row = (s3key: string, versions: unknown = null) => ({ s3key, content_type: "text/html", versions });

  it("keeps the replaced file as the newest version", () => {
    expect(versionsAfterReplace(row("k1"), "k2", 7, NOW)).toEqual([
      { s3key: "k1", content_type: "text/html", replaced_at: NOW.toISOString(), replaced_by: 7 },
    ]);
  });

  it("creates no version when the key does not change", () => {
    expect(versionsAfterReplace(row("k1"), "k1", 7, NOW)).toBeNull();
  });

  it("keeps the current file plus four older ones: five in all", () => {
    let current = row("k0");
    for (let i = 1; i <= 9; i++) {
      const versions = versionsAfterReplace(current, `k${i}`, 7, NOW)!;
      current = row(`k${i}`, versions);
    }
    const kept = readVersions(current.versions).map((v) => v.s3key);
    expect(kept).toEqual(["k8", "k7", "k6", "k5"]);
    expect(kept).toHaveLength(MAX_OLDER_VERSIONS);
  });

  it("restore makes the old file current, the current one the newest version, and lists no key twice", () => {
    const versions = [
      { s3key: "k2", content_type: "a/b", replaced_at: "2026-11-30T00:00:00.000Z", replaced_by: 3 },
      { s3key: "k1", content_type: "c/d", replaced_at: "2026-11-29T00:00:00.000Z", replaced_by: 3 },
    ];
    const plan = planRestore(row("k3", versions), "k1", 7, NOW)!;
    expect(plan.s3key).toBe("k1");
    expect(plan.content_type).toBe("c/d");
    expect(plan.versions.map((v) => v.s3key)).toEqual(["k3", "k2"]);
    expect(plan.versions[0]).toMatchObject({ replaced_by: 7, replaced_at: NOW.toISOString() });
  });

  it("refuses to restore a key that is not one of the row's versions, the current one included", () => {
    const versions = [{ s3key: "k1", content_type: null, replaced_at: NOW.toISOString(), replaced_by: null }];
    expect(planRestore(row("k2", versions), "user_9/someone-elses-file", 7, NOW)).toBeNull();
    expect(planRestore(row("k2", versions), "k2", 7, NOW)).toBeNull();
  });

  it("re-uploading a key that is already a version does not list it twice", () => {
    const versions = [{ s3key: "k1", content_type: null, replaced_at: NOW.toISOString(), replaced_by: null }];
    expect(versionsAfterReplace(row("k2", versions), "k1", 7, NOW)!.map((v) => v.s3key)).toEqual(["k2"]);
  });
});

describe("opens", () => {
  it("counts today and prunes days older than the kept window", () => {
    const old = new Date(NOW.getTime());
    old.setUTCDate(old.getUTCDate() - OPENS_KEPT_DAYS);
    const before = { [old.toISOString().slice(0, 10)]: 9, "2026-11-30": 2, "2026-12-01": 1 };
    expect(opensAfterOpen(before, NOW)).toEqual({ "2026-11-30": 2, "2026-12-01": 2 });
    expect(opensAfterOpen(null, NOW)).toEqual({ "2026-12-01": 1 });
  });

  it("sums the last 30 days, today included, and nothing older or in the future", () => {
    const opens = { "2026-12-01": 1, "2026-11-02": 4, "2026-11-01": 100, "2026-12-02": 50 };
    expect(opensInLastDays(opens, NOW, 30)).toBe(5);
    expect(opensInLastDays(undefined, NOW, 30)).toBe(0);
  });

  it("recognises a preview request", () => {
    expect(isPreviewRequest({ preview: "1" })).toBe(true);
    expect(isPreviewRequest({ preview: "true" })).toBe(true);
    expect(isPreviewRequest({ preview: "0" })).toBe(false);
    expect(isPreviewRequest({})).toBe(false);
    expect(isPreviewRequest(undefined)).toBe(false);
  });
});

describe("used by", () => {
  const tool = { id: "mv_pitch_export_excel", name: "Excel export" };

  it("records a first use", () => {
    expect(usedByAfterUse(null, tool, NOW)).toEqual([{ type: "tool", ...tool, at: NOW.toISOString() }]);
  });

  it("does not rewrite the row for a use it already knows from today", () => {
    const current = usedByAfterUse(null, tool, new Date("2026-12-01T09:00:00.000Z"));
    expect(usedByAfterUse(current, tool, NOW)).toBeNull();
  });

  it("refreshes after a day, moves the tool to the front, and follows a renamed tool", () => {
    const other = { type: "tool", id: "other", name: "Other", at: "2026-11-30T12:00:00.000Z" };
    const stale = [other, { type: "tool", ...tool, at: "2026-11-29T00:00:00.000Z" }];
    expect(usedByAfterUse(stale, tool, NOW)!.map((u) => u.id)).toEqual([tool.id, "other"]);
    const fresh = [{ type: "tool", ...tool, at: NOW.toISOString() }];
    expect(usedByAfterUse(fresh, { ...tool, name: "Excel-Export" }, NOW)![0]!.name).toBe("Excel-Export");
  });

  it("caps the list", () => {
    const many = Array.from({ length: MAX_USED_BY }, (_, i) => ({
      type: "tool", id: `t${i}`, name: `T${i}`, at: "2026-11-30T00:00:00.000Z",
    }));
    const next = usedByAfterUse(many, tool, NOW)!;
    expect(next).toHaveLength(MAX_USED_BY);
    expect(next[0]!.id).toBe(tool.id);
  });
});

describe("people", () => {
  it("builds a name without ever using the email", () => {
    expect(personName({ id: 1, firstname: "Vera", lastname: "M." }, 1)).toBe("Vera M.");
    expect(personName({ id: 1, firstname: " ", lastname: null, name: "vera" }, 1)).toBe("vera");
    expect(personName(undefined, 12)).toBe("User 12");
    expect(personName({ id: 1, email: "v@example.com" } as any, 1)).toBe("User 1");
  });

  it("reads the float user-id columns", () => {
    expect(userIdOf(12)).toBe(12);
    expect(userIdOf("12")).toBe(12);
    expect(userIdOf(0)).toBeNull();
    expect(userIdOf(null)).toBeNull();
    expect(userIdOf("abc")).toBeNull();
    expect(personRef(12, new Map([[12, { id: 12, firstname: "A", lastname: "B" }]]))).toEqual({ id: 12, name: "A B" });
    expect(personRef(null, new Map())).toBeNull();
  });
});
