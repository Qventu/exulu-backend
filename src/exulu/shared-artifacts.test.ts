import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  normalizeS3Key,
  isHtmlKey,
  deriveFilename,
  slugifyShareName,
  isExpired,
  validateCreateInput,
  validateUpdateInput,
  planShareUpdate,
  canManageShare,
  ownsObjectKey,
  hashSharePassword,
  verifySharePassword,
  contentHeadersFor,
  publicMetaFor,
  getSharedArtifactByName,
  validateAgentSlots,
  validateExternalAccess,
  validateExternalAccessUpdate,
  externalAccessNeedsTeams,
  externalAccessCheckApplies,
  mayChangeExternalRelease,
  readAgentSlots,
  type AgentSlot,
} from "./shared-artifacts";

describe("normalizeS3Key", () => {
  test("strips a leading bucket segment", () => {
    expect(normalizeS3Key("my-bucket/sessions/a/report.html", "my-bucket")).toBe(
      "sessions/a/report.html",
    );
  });
  test("leaves a bare key untouched", () => {
    expect(normalizeS3Key("sessions/a/report.html", "my-bucket")).toBe(
      "sessions/a/report.html",
    );
  });
  test("url-decodes segments", () => {
    expect(normalizeS3Key("sessions/a%20b/r.html", "my-bucket")).toBe(
      "sessions/a b/r.html",
    );
  });
});

describe("isHtmlKey", () => {
  test.each([
    ["a/b.html", true],
    ["a/b.htm", true],
    ["a/B.HTML", true],
    ["a/b.pdf", false],
    ["a/b.docx", false],
  ])("%s -> %s", (key, expected) => {
    expect(isHtmlKey(key)).toBe(expected);
  });
});

describe("deriveFilename", () => {
  test("returns the basename", () => {
    expect(deriveFilename("sessions/a/report.pdf")).toBe("report.pdf");
  });
  test("drops the _EXULU_ upload prefix", () => {
    expect(deriveFilename("uploads/9f3a_EXULU_quarterly.xlsx")).toBe("quarterly.xlsx");
  });
});

describe("slugifyShareName", () => {
  test("produces a url-safe slug from a key", () => {
    expect(slugifyShareName("uploads/9f3a_EXULU_Quarterly Report.pdf")).toBe(
      "quarterly-report.pdf",
    );
  });
});

describe("isExpired", () => {
  const now = new Date("2026-06-24T00:00:00Z");
  test("null never expires", () => {
    expect(isExpired(null, now)).toBe(false);
  });
  test("past date is expired", () => {
    expect(isExpired("2026-06-23T00:00:00Z", now)).toBe(true);
  });
  test("future date is not expired", () => {
    expect(isExpired("2026-06-25T00:00:00Z", now)).toBe(false);
  });
});

describe("validateCreateInput", () => {
  const now = new Date("2026-06-24T00:00:00Z");
  test("accepts a valid public input", () => {
    expect(
      validateCreateInput({ s3key: "a.html", name: "a", auth_mode: "public" }, now),
    ).toEqual({ ok: true });
  });
  test("rejects missing s3key", () => {
    const r = validateCreateInput({ name: "a", auth_mode: "public" }, now);
    expect(r.ok).toBe(false);
  });
  test("rejects bad auth_mode", () => {
    const r = validateCreateInput({ s3key: "a", name: "a", auth_mode: "nope" }, now);
    expect(r.ok).toBe(false);
  });
  test("password mode requires a password", () => {
    const r = validateCreateInput({ s3key: "a", name: "a", auth_mode: "password" }, now);
    expect(r.ok).toBe(false);
  });
  test("rejects a past expiry", () => {
    const r = validateCreateInput(
      { s3key: "a", name: "a", auth_mode: "public", expires_at: "2026-06-23T00:00:00Z" },
      now,
    );
    expect(r.ok).toBe(false);
  });
  test("rejects an unparseable expiry", () => {
    const r = validateCreateInput(
      { s3key: "a", name: "a", auth_mode: "public", expires_at: "garbage" },
      now,
    );
    expect(r.ok).toBe(false);
  });
});

describe("password hashing", () => {
  test("hash then verify round-trips", async () => {
    const hash = await hashSharePassword("hunter2");
    expect(await verifySharePassword("hunter2", hash)).toBe(true);
    expect(await verifySharePassword("wrong", hash)).toBe(false);
  });
});

describe("contentHeadersFor", () => {
  test("html serves inline as text/html", () => {
    expect(contentHeadersFor("a/b.html", null, "b.html")).toEqual({
      contentType: "text/html; charset=utf-8",
    });
  });
  test("non-html serves as an attachment with the filename", () => {
    expect(contentHeadersFor("a/b.pdf", "application/pdf", "b.pdf")).toEqual({
      contentType: "application/pdf",
      disposition: 'attachment; filename="b.pdf"',
    });
  });
  test("falls back to octet-stream when content type unknown", () => {
    expect(contentHeadersFor("a/b.bin", null, "b.bin")).toEqual({
      contentType: "application/octet-stream",
      disposition: 'attachment; filename="b.bin"',
    });
  });
});

// A `validateCreateInput — grant_viewer_identity` block stood here, proving
// the create route refused the flag. Gone with the flag: `auth_mode: "regular"`
// is the capability now, and `auth_mode`'s own validation is covered by the
// `validateCreateInput` block above.
//
// What replaced it as the thing worth asserting: a create body that carries the
// retired field is now simply ignored rather than rejected, which is the
// behaviour change a caller would notice.
describe("validateCreateInput — the retired grant field", () => {
  const now = new Date("2026-10-08T00:00:00Z");
  const valid = {
    s3key: "artifacts/app.html",
    name: "app.html",
    auth_mode: "regular",
  };

  test("accepts a body that still carries grant_viewer_identity — the field is inert, not an error", () => {
    expect(
      validateCreateInput({ ...valid, grant_viewer_identity: true } as any, now),
    ).toEqual({ ok: true });
  });

  test("accepts a body that omits it", () => {
    expect(validateCreateInput({ ...valid } as any, now)).toEqual({ ok: true });
  });
});

describe("getSharedArtifactByName", () => {
  test("queries shared_artifacts by name and returns the first row", async () => {
    const first = jest.fn().mockResolvedValue({ id: "x", name: "report" });
    const where = jest.fn().mockReturnValue({ first });
    const db: any = jest.fn().mockReturnValue({ where });

    const row = await getSharedArtifactByName(db, "report");

    expect(db).toHaveBeenCalledWith("shared_artifacts");
    expect(where).toHaveBeenCalledWith({ name: "report" });
    expect(row).toEqual({ id: "x", name: "report" });
  });
});

describe("publicMetaFor", () => {
  const row = {
    auth_mode: "regular",
    expires_at: null,
    s3key: "artifacts/123_EXULU_app.html",
    content_type: null,
  };

  test("reports exactly the low-sensitivity fields, and auth_mode among them", () => {
    expect(publicMetaFor(row)).toEqual({
      auth_mode: "regular",
      expires_at: null,
      filename: "app.html",
      content_type: null,
      is_html: true,
      kind: null,
    });
  });

  // The payload is unauthenticated, so what it does NOT carry is as much the
  // contract as what it does. The retired grant field must not reappear, and
  // the password hash must never be reachable through it.
  test("does not report a retired or sensitive field even when the row carries one", () => {
    const meta = publicMetaFor({
      ...row,
      grant_viewer_identity: true,
      password_hash: "$2b$12$notasecretreally",
    } as any);
    expect(meta).not.toHaveProperty("grant_viewer_identity");
    expect(meta).not.toHaveProperty("password_hash");
  });

  test("passes auth_mode through verbatim — it is the capability", () => {
    expect(publicMetaFor({ ...row, auth_mode: "password" }).auth_mode).toBe("password");
    expect(publicMetaFor({ ...row, auth_mode: "public" }).auth_mode).toBe("public");
  });

  test("marks a non-html key as not html", () => {
    expect(publicMetaFor({ ...row, s3key: "a/b.pdf" }).is_html).toBe(false);
    expect(publicMetaFor({ ...row, kind: "template" } as any).kind).toBe("template");
  });
});

// describe("authorizeIdentityGrant") and describe("parseIdentityGrantBody")
// stood here. Both helpers were removed along with the PATCH route they
// served — `auth_mode: "regular"` is now the capability on its own, so there
// is no grant to authorize or parse. The retained rejection of the field at
// create time is still covered by the
// `validateCreateInput — grant_viewer_identity` block above.

describe("canManageShare", () => {
  test("the creator may manage", () => {
    expect(canManageShare({ created_by: 7 }, { id: 7 })).toBe(true);
  });
  test("a super admin may manage anyone's share", () => {
    expect(canManageShare({ created_by: 7 }, { id: 2, super_admin: true })).toBe(true);
  });
  test("another user may not", () => {
    expect(canManageShare({ created_by: 7 }, { id: 2, super_admin: false })).toBe(false);
  });
  test("a share without a creator is super-admin only", () => {
    expect(canManageShare({ created_by: null }, { id: 2 })).toBe(false);
  });
});

describe("validateUpdateInput", () => {
  const now = new Date("2026-10-19T12:00:00Z");
  const regular = { name: "a", auth_mode: "regular", password_hash: null, rights_mode: "private", created_by: 1 };
  const pw = { ...regular, auth_mode: "password", password_hash: "$2a$10$hash", rights_mode: "public" };
  test("an empty patch is fine", () => {
    expect(validateUpdateInput({}, regular, now)).toEqual({ ok: true });
  });
  test("switching to password mode needs a password", () => {
    expect(validateUpdateInput({ auth_mode: "password" }, regular, now)).toEqual({
      ok: false,
      message: "A password is required for password mode.",
    });
  });
  test("a password share keeps its password when none is given", () => {
    expect(validateUpdateInput({ expires_at: null }, pw, now)).toEqual({ ok: true });
  });
  test("rejects an unknown auth_mode", () => {
    expect(validateUpdateInput({ auth_mode: "magic" }, regular, now).ok).toBe(false);
  });
  test("rejects a past expiry and an invalid date", () => {
    expect(validateUpdateInput({ expires_at: "2020-01-01T00:00:00Z" }, regular, now).ok).toBe(false);
    expect(validateUpdateInput({ expires_at: "yesterday" }, regular, now).ok).toBe(false);
  });
  test("rejects a name without url-safe characters", () => {
    expect(validateUpdateInput({ name: "***" }, regular, now).ok).toBe(false);
  });
  test("rejects an unknown rights_mode", () => {
    expect(validateUpdateInput({ rights_mode: "friends" }, regular, now).ok).toBe(false);
  });
});

describe("planShareUpdate", () => {
  const now = new Date("2026-10-19T12:00:00Z");
  const regular = { name: "a", auth_mode: "regular", password_hash: null, rights_mode: "users", created_by: 1 };
  const pw = { ...regular, auth_mode: "password", password_hash: "$old", rights_mode: "public" };
  test("renames through the slug", () => {
    expect(planShareUpdate({ name: "My Report (final)" }, regular, null, now).name).toBe("my-report-final");
  });
  test("keeps a regular share's rights_mode when the patch does not name one", () => {
    const patch = planShareUpdate({ expires_at: null }, regular, null, now);
    expect(patch.rights_mode).toBe("users");
    expect(patch.expires_at).toBeNull();
    expect(patch.password_hash).toBeNull();
  });
  test("leaving password mode drops the hash and resets rights_mode to the sentinel", () => {
    const patch = planShareUpdate({ auth_mode: "public" }, pw, null, now);
    expect(patch.password_hash).toBeNull();
    expect(patch.rights_mode).toBe("public");
  });
  test("a new password replaces the hash; none keeps it", () => {
    expect(planShareUpdate({ password: "x" }, pw, "$new", now).password_hash).toBe("$new");
    expect(planShareUpdate({}, pw, null, now).password_hash).toBe("$old");
  });
  test("entering regular mode from a password share starts private", () => {
    expect(planShareUpdate({ auth_mode: "regular" }, pw, null, now).rights_mode).toBe("private");
  });
  test("stamps updatedAt", () => {
    expect(planShareUpdate({}, regular, null, now).updatedAt).toBe(now);
  });
});

describe("ownsObjectKey", () => {
  test("the caller's own prefix, with and without the general prefix", () => {
    expect(ownsObjectKey("user_7/abc-_EXULU_app.html", { id: 7 })).toBe(true);
    expect(ownsObjectKey("imp/user_7/abc-_EXULU_app.html", { id: 7 }, "imp")).toBe(true);
    expect(ownsObjectKey("imp/user_7/abc-_EXULU_app.html", { id: 7 }, "imp/")).toBe(true);
  });
  test("someone else's prefix, or no user prefix at all, is refused", () => {
    expect(ownsObjectKey("user_8/x.html", { id: 7 })).toBe(false);
    expect(ownsObjectKey("shared-artifacts/x/index.html", { id: 7 })).toBe(false);
    expect(ownsObjectKey("imp/user_8/x.html", { id: 7 }, "imp")).toBe(false);
  });
  test("API-key callers own user_api/, super admins own everything", () => {
    expect(ownsObjectKey("user_api/x.html", { id: 26, type: "api" })).toBe(true);
    expect(ownsObjectKey("user_26/x.html", { id: 26, type: "api" })).toBe(false);
    expect(ownsObjectKey("shared-artifacts/x/index.html", { id: 7, super_admin: true })).toBe(true);
  });
  test("project files are refused for users and API keys; only the super-admin bypass reaches them", () => {
    expect(ownsObjectKey("projects/p1/files/a.pdf", { id: 7 })).toBe(false);
    expect(ownsObjectKey("imp/projects/p1/files/a.pdf", { id: 7 }, "imp")).toBe(false);
    expect(ownsObjectKey("imp/projects/p1/files/a.pdf", { id: 26, type: "api" }, "imp")).toBe(false);
    expect(ownsObjectKey("imp/projects/p1/files/a.pdf", { id: 7, super_admin: true }, "imp")).toBe(true);
  });
});

describe("validateUpdateInput / planShareUpdate with s3key", () => {
  const now = new Date("2026-10-19T12:00:00Z");
  const row = { name: "a", auth_mode: "regular", password_hash: null, rights_mode: "public", created_by: 1 };
  test("rejects an empty s3key", () => {
    expect(validateUpdateInput({ s3key: " " }, row, now).ok).toBe(false);
  });
  test("re-points the share and keeps everything else", () => {
    const patch = planShareUpdate({ s3key: "user_1/new.html", content_type: "text/html" }, row, null, now);
    expect(patch.s3key).toBe("user_1/new.html");
    expect(patch.content_type).toBe("text/html");
    expect(patch.auth_mode).toBe("regular");
    expect(patch.rights_mode).toBe("public");
  });
});

describe("validateAgentSlots", () => {
  test("accepts a well-formed list", () => {
    const r = validateAgentSlots([{ key: "analyse", agentId: "a1" }]);
    expect(r).toEqual({ ok: true, slots: [{ key: "analyse", agentId: "a1" }] });
  });
  test("accepts an empty list", () => {
    expect(validateAgentSlots([])).toEqual({ ok: true, slots: [] });
  });
  test("rejects a non-array", () => {
    expect(validateAgentSlots({ key: "a" }).ok).toBe(false);
  });
  test("rejects a blank or non-string key", () => {
    expect(validateAgentSlots([{ key: "  ", agentId: "a1" }]).ok).toBe(false);
    expect(validateAgentSlots([{ key: 7, agentId: "a1" }]).ok).toBe(false);
  });
  test("rejects a blank or non-string agentId", () => {
    expect(validateAgentSlots([{ key: "a", agentId: "" }]).ok).toBe(false);
  });
  test("rejects duplicate keys — a button could not bind unambiguously", () => {
    const r = validateAgentSlots([
      { key: "analyse", agentId: "a1" },
      { key: "analyse", agentId: "a2" },
    ]);
    expect(r.ok).toBe(false);
  });
  test("ignores unknown properties rather than storing them", () => {
    const r = validateAgentSlots([{ key: "a", agentId: "a1", extra: 1 }]);
    expect(r).toEqual({ ok: true, slots: [{ key: "a", agentId: "a1" }] });
  });
});

describe("validateUpdateInput with agent_slots", () => {
  const row = { name: "x", auth_mode: "regular", password_hash: null, rights_mode: "private", created_by: 1 };
  test("rejects a malformed agent_slots payload", () => {
    expect(validateUpdateInput({ agent_slots: "nope" } as any, row, new Date()).ok).toBe(false);
  });
});

describe("planShareUpdate with agent_slots", () => {
  const row = { name: "x", auth_mode: "regular", password_hash: null, rights_mode: "private", created_by: 1 };
  test("writes normalised slots when given", () => {
    const patch = planShareUpdate({ agent_slots: [{ key: "a", agentId: "a1", extra: 1 }] } as any, row, null, new Date());
    expect(patch.agent_slots).toEqual([{ key: "a", agentId: "a1" }]);
  });
  test("omits the column when not given", () => {
    expect("agent_slots" in planShareUpdate({}, row, null, new Date())).toBe(false);
  });
});

describe("readAgentSlots (defensive read of a jsonb column)", () => {
  test("passes a well-formed list through", () => {
    const stored: AgentSlot[] = [{ key: "analyse", agentId: "a1" }];
    expect(readAgentSlots(stored)).toEqual(stored);
  });

  // The exact corruption the raw-array write produced: node-postgres
  // serialises `[]` as the Postgres array literal `{}`, which Postgres accepts
  // for a jsonb column as a valid JSON *object*. Every reader of this column
  // types it `AgentSlot[]` and calls `.some`/`.map` on it, so without this an
  // already-saved share is permanently broken in the UI — the dialog throws on
  // reopen and the next save posts `{}` and is rejected 400.
  test("coerces the `{}` an empty raw-array write left behind to an empty list", () => {
    expect(readAgentSlots({})).toEqual([]);
  });

  test("coerces a populated object, a null and an undefined column to an empty list", () => {
    expect(readAgentSlots({ "0": { key: "a", agentId: "a1" } })).toEqual([]);
    expect(readAgentSlots(null)).toEqual([]);
    expect(readAgentSlots(undefined)).toEqual([]);
  });

  test("unwraps a column holding a JSON string (a double-stringified write)", () => {
    expect(readAgentSlots('[{"key":"a","agentId":"a1"}]')).toEqual([
      { key: "a", agentId: "a1" },
    ]);
  });

  test("a string that is not JSON at all is an empty list, not a throw", () => {
    expect(readAgentSlots("{\"{\\\"key\\\":\\\"a\\\"}\"}")).toEqual([]);
    expect(readAgentSlots("nope")).toEqual([]);
  });
});

/**
 * The PATCH route's own write of `agent_slots`, as a source-text invariant.
 *
 * Why a source invariant and not a behavioural test: `planShareUpdate` is
 * pure and already tested, and the bug this locks down is not in it — it is
 * in what the ROUTE does with the patch before handing it to knex. No backend
 * test touches a database, and the type system cannot see it either (the
 * patch is `Record<string, unknown>` and knex takes anything), so there is no
 * other gate available. Same technique, and the same reason, as the /panel
 * route's wiring tests below.
 *
 * What it protects: `agent_slots` is `jsonb`, knex's `prepBindings` is the
 * identity function for pg, and node-postgres then serialises a JS array as a
 * POSTGRES ARRAY LITERAL rather than JSON — `[{key,agentId}]` becomes
 * `{"{\"key\":…}"}` (invalid JSON, so the write 500s) and `[]` becomes `{}`
 * (valid JSON, but an object, so the column is silently corrupted for every
 * reader). This class of bug survived eleven task reviews; it needs a gate.
 */
describe("PATCH /shared-artifacts/:name — the agent_slots write site", () => {
  const source = readFileSync(join(__dirname, "routes.ts"), "utf8");

  /** The PATCH handler's source, so each assertion sees that route only. */
  function patchHandler(): string {
    const start = source.indexOf('app.patch("/shared-artifacts/:name"');
    const end = source.indexOf("\n  app.", start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
  }

  test("stringifies agent_slots rather than handing knex a raw JS array", () => {
    expect(patchHandler()).toContain("JSON.stringify(patch.agent_slots)");
  });

  test("the stringify happens before the patch reaches .update()", () => {
    const handler = patchHandler();
    const stringify = handler.indexOf("JSON.stringify(patch.agent_slots)");
    const update = handler.indexOf(".update(patch)");
    expect(stringify).toBeGreaterThan(-1);
    expect(update).toBeGreaterThan(-1);
    expect(stringify).toBeLessThan(update);
  });

  // Guarded, because planShareUpdate omits the key entirely when the body did
  // not carry it (its own test asserts that) — an unguarded stringify would
  // write the literal string "undefined" into the column on EVERY patch.
  test("the stringify is guarded on the column actually being in the patch", () => {
    const handler = patchHandler();
    const guard = handler.indexOf("patch.agent_slots !== undefined");
    const stringify = handler.indexOf("JSON.stringify(patch.agent_slots)");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(stringify);
  });

  // Both reads of this column go through readAgentSlots, so a database that
  // already took a raw-array save recovers instead of staying broken.
  test("both readers coerce the stored column instead of trusting it", () => {
    expect(patchHandler()).toContain("readAgentSlots(updated.agent_slots)");
    expect(source).toContain("readAgentSlots(row.agent_slots)");
  });
});

/**
 * GET /shared-artifacts/:name/panel lives directly in routes.ts, a factory
 * that takes a live Postgres client and has no supertest seam (same
 * situation as GDPR's claim_checks paths — see claim-check/gdpr-paths.test.ts,
 * whose `region` helper this mirrors). So this is a source-text invariant
 * over the handler region, not a behavioural test: it locks in that a
 * non-regular row 404s (before the RBAC access check runs, so no RBAC side
 * effect ever fires for a share this endpoint is not meant to serve), and
 * that an expired row 410s like every other read path on this resource
 * (/meta, /content, /access) — easy to miss by hand, because the real flow
 * hits /meta first and never reaches /panel once that already says expired.
 */
describe("GET /shared-artifacts/:name/panel (route wiring)", () => {
  const source = readFileSync(join(__dirname, "routes.ts"), "utf8");

  /** The panel handler's source, so each assertion sees that route only. */
  function panelHandler(): string {
    const start = source.indexOf('app.get("/shared-artifacts/:name/panel"');
    const end = source.indexOf("\n  app.", start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
  }

  test("404s a non-regular row rather than returning an empty list", () => {
    const handler = panelHandler();
    const authModeCheck = handler.indexOf('auth_mode !== "regular"');
    expect(authModeCheck).toBeGreaterThan(-1);
    const nextBraceEnd = handler.indexOf("}", authModeCheck);
    expect(handler.slice(authModeCheck, nextBraceEnd)).toMatch(/status\(404\)/);
  });

  test("the 404 on a non-regular row happens before the RBAC access check", () => {
    const handler = panelHandler();
    const authModeCheck = handler.indexOf('auth_mode !== "regular"');
    const accessCheck = handler.indexOf("checkRecordAccess");
    expect(authModeCheck).toBeGreaterThan(-1);
    expect(accessCheck).toBeGreaterThan(-1);
    expect(authModeCheck).toBeLessThan(accessCheck);
  });

  // Every other read path for this resource (/meta, /content, /access) 410s
  // an expired share. The real flow would mask a missing check here — the
  // viewer page calls /meta first and renders "expired" before it would ever
  // reach /panel — which is exactly why it has to be locked in on its own.
  test("answers 410 on an expired row — not 200, not 404", () => {
    const handler = panelHandler();
    const expiryCheck = handler.indexOf("isExpired(row.expires_at");
    expect(expiryCheck).toBeGreaterThan(-1);
    const nextBraceEnd = handler.indexOf("}", expiryCheck);
    expect(handler.slice(expiryCheck, nextBraceEnd)).toMatch(/status\(410\)/);
  });

  test("the 410 check sits between the 404-on-missing-row and the mode/access checks, like /access", () => {
    const handler = panelHandler();
    const notFoundCheck = handler.indexOf("if (!row)");
    const expiryCheck = handler.indexOf("isExpired(row.expires_at");
    const authModeCheck = handler.indexOf('auth_mode !== "regular"');
    expect(notFoundCheck).toBeGreaterThan(-1);
    expect(expiryCheck).toBeGreaterThan(notFoundCheck);
    expect(authModeCheck).toBeGreaterThan(expiryCheck);
  });
});

describe("validateExternalAccess", () => {
  const released = { external_access: true, auth_mode: "regular", rights_mode: "teams" };
  test("null when absent, false, or a valid regular share", () => {
    expect(validateExternalAccess({ auth_mode: "password" })).toBeNull();
    expect(validateExternalAccess({ external_access: false, auth_mode: "public" })).toBeNull();
    expect(validateExternalAccess({ ...released, teams: [{ name: "sales" }] })).toBeNull();
  });
  test("rejects a non-boolean", () => {
    expect(validateExternalAccess({ external_access: "yes", auth_mode: "regular" })).toMatch(/boolean/);
  });
  test("rejects true on a non-login share", () => {
    expect(validateExternalAccess({ external_access: true, auth_mode: "password" })).toBe("External release requires a login share.");
    expect(validateExternalAccess({ external_access: true, auth_mode: "public" })).toBe("External release requires a login share.");
  });
  test("rejects the team named external, case-insensitively", () => {
    for (const name of ["external", "External", " EXTERNAL "]) {
      expect(validateExternalAccess({ ...released, teams: [{ name: "sales" }, { name }] })).toBe(
        'The team "external" holds self-registered guests and cannot be used for external release.',
      );
    }
  });
  test("requires rights_mode teams and at least one team", () => {
    const text = "External release requires the share to be granted to at least one team.";
    for (const rights_mode of ["public", "private", "users", "roles", undefined]) {
      expect(validateExternalAccess({ ...released, rights_mode, teams: [{ name: "sales" }] })).toBe(text);
    }
    expect(validateExternalAccess({ ...released, teams: [] })).toBe(text);
    expect(validateExternalAccess({ ...released })).toBe(text);
  });
});

describe("mayChangeExternalRelease", () => {
  const creator = { id: 7, super_admin: false };
  const admin = { id: 1, super_admin: true };
  test("only a super admin may set the flag from not-true to true", () => {
    expect(mayChangeExternalRelease(creator, true, false)).toBe(false);
    expect(mayChangeExternalRelease(creator, true, undefined)).toBe(false);
    expect(mayChangeExternalRelease(creator, true, null)).toBe(false);
    expect(mayChangeExternalRelease(admin, true, false)).toBe(true);
  });
  test("clearing, keeping, or not touching the flag is not restricted", () => {
    expect(mayChangeExternalRelease(creator, false, true)).toBe(true);
    expect(mayChangeExternalRelease(creator, undefined, true)).toBe(true);
    expect(mayChangeExternalRelease(creator, true, true)).toBe(true);
    expect(mayChangeExternalRelease(creator, undefined, false)).toBe(true);
    expect(mayChangeExternalRelease(creator, "yes", false)).toBe(true); // a 400, not a 403
  });
});

describe("external_access on update", () => {
  const row = { auth_mode: "regular", external_access: true, rights_mode: "teams" };
  const sales = [{ name: "sales" }];
  const needsTeam = "External release requires the share to be granted to at least one team.";
  test("moving a flagged share off regular is refused unless the body clears the flag", () => {
    expect(validateExternalAccessUpdate({ auth_mode: "public" }, row, [])).toBe("External release requires a login share.");
    expect(validateExternalAccessUpdate({ auth_mode: "public", external_access: false }, row, [])).toBeNull();
  });
  test("an unflagged non-regular row is unaffected", () => {
    expect(validateExternalAccessUpdate({ auth_mode: "public" }, { auth_mode: "regular", external_access: false }, [])).toBeNull();
  });
  test("evaluates the resulting state of a released share", () => {
    expect(validateExternalAccessUpdate({ name: "x" }, row, sales)).toBeNull();
    expect(validateExternalAccessUpdate({ rights_mode: "public" }, row, sales)).toBe(needsTeam);
    expect(validateExternalAccessUpdate({ rights_mode: "users" }, row, sales)).toBe(needsTeam);
    expect(validateExternalAccessUpdate({ rbac: { teams: [] } }, row, [])).toBe(needsTeam);
    expect(validateExternalAccessUpdate({ name: "x" }, { ...row, rights_mode: "private" }, sales)).toBe(needsTeam);
    expect(validateExternalAccessUpdate({ rights_mode: "public", external_access: false }, row, [])).toBeNull();
  });
  test("releasing an unreleased share needs the resulting rights_mode teams", () => {
    const off = { auth_mode: "regular", external_access: false, rights_mode: "private" };
    expect(validateExternalAccessUpdate({ external_access: true }, off, sales)).toBe(needsTeam);
    expect(validateExternalAccessUpdate({ external_access: true, rights_mode: "teams" }, off, sales)).toBeNull();
  });
  test("the check applies whenever the body names the flag or the row is released", () => {
    expect(externalAccessCheckApplies({}, row)).toBe(true);
    expect(externalAccessCheckApplies({ auth_mode: "public" }, row)).toBe(true);
    expect(externalAccessCheckApplies({ external_access: false }, { ...row, external_access: false })).toBe(true);
    expect(externalAccessCheckApplies({ name: "x" }, { ...row, external_access: false })).toBe(false);
    expect(externalAccessCheckApplies({ name: "x" }, { ...row, external_access: null })).toBe(false);
  });
  test("needsTeams only for a released regular result", () => {
    expect(externalAccessNeedsTeams({}, row)).toBe(true);
    expect(externalAccessNeedsTeams({ external_access: false }, row)).toBe(false);
    expect(externalAccessNeedsTeams({}, { auth_mode: "regular", external_access: false })).toBe(false);
  });
  test("planShareUpdate writes the flag only when given", () => {
    const r = { name: "a", auth_mode: "regular", password_hash: null, rights_mode: "private", created_by: 1 };
    expect(planShareUpdate({ external_access: true }, r, null, new Date())).toMatchObject({ external_access: true });
    expect(planShareUpdate({}, r, null, new Date())).not.toHaveProperty("external_access");
  });
});

describe("publicMetaFor", () => {
  test("never reports external_access", () => {
    const meta = publicMetaFor({ auth_mode: "regular", s3key: "a/b.html", external_access: true } as any);
    expect(meta).not.toHaveProperty("external_access");
  });
});

/**
 * The artifact library's additions to handlers that live directly in
 * routes.ts (PATCH, /settings, /content) — source-text invariants, for the
 * reason given above: that factory cannot be mounted without Postgres. The
 * rules themselves are tested in artifact-library.test.ts.
 */
describe("artifact library wiring in routes.ts", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const source = readFileSync(join(__dirname, "routes.ts"), "utf8");
  const handler = (signature: string) => {
    const start = source.indexOf(signature);
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("\n  app.", start + 1);
    return source.slice(start, end === -1 ? undefined : end);
  };

  test("PATCH validates the library fields before it writes", () => {
    const patch = handler('app.patch("/shared-artifacts/:name"');
    const plan = patch.indexOf("planDetails(input, now)");
    expect(plan).toBeGreaterThan(-1);
    expect(plan).toBeLessThan(patch.indexOf(".update(patch)"));
  });

  test("PATCH keeps the replaced file as a version and stringifies both json columns", () => {
    const patch = handler('app.patch("/shared-artifacts/:name"');
    const update = patch.indexOf(".update(patch)");
    for (const needle of [
      "versionsAfterReplace(row, patch.s3key",
      "patch.versions = JSON.stringify(versions)",
      "patch.tags = JSON.stringify(patch.tags)",
      "patch.updated_by = userIdOf(auth.user.id)",
    ]) {
      const at = patch.indexOf(needle);
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(update);
    }
  });

  test("the ownership check on a new key still runs before the version is planned", () => {
    const patch = handler('app.patch("/shared-artifacts/:name"');
    expect(patch.indexOf("ownsObjectKey(input.s3key")).toBeLessThan(patch.indexOf("versionsAfterReplace("));
  });

  test("/settings serves the versions only behind canManageShare", () => {
    const settings = handler('app.get("/shared-artifacts/:name/settings"');
    expect(settings.indexOf("canManageShare(row, auth.user)")).toBeLessThan(settings.indexOf("readVersions(row.versions)"));
  });

  test("/content counts an open only after every gate and the read, and never for a preview", () => {
    const content = handler('app.get("/shared-artifacts/:name/content"');
    const count = content.indexOf("opensAfterOpen(row.opens");
    expect(count).toBeGreaterThan(content.indexOf("verifySharePassword("));
    expect(count).toBeGreaterThan(content.indexOf("checkRecordAccess("));
    expect(count).toBeGreaterThan(content.indexOf("getS3ObjectBytes(row.s3key"));
    expect(content.indexOf("!isPreviewRequest(req.query")).toBeLessThan(count);
    expect(count).toBeLessThan(content.indexOf("res.send(bytes)"));
  });

  test("the overview uses the same visibility rule as the generated list", () => {
    expect(source).toContain("visibleTo: (query, user) => applyAccessControl(sharedArtifactsSchema(), query, user)");
  });
});

