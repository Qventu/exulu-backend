import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addCoreFields, coreSchemas } from "./core-schema";

describe("shared_artifacts schema", () => {
  test("is registered with the expected shape", () => {
    const schema = coreSchemas.get().sharedArtifactsSchema();
    expect(schema.name.plural).toBe("shared_artifacts");
    expect(schema.name.singular).toBe("shared_artifact");
    const fieldNames = schema.fields.map((f) => f.name);
    expect(fieldNames).toEqual(
      expect.arrayContaining([
        "name",
        "s3key",
        "auth_mode",
        "password_hash",
        "expires_at",
        "content_type",
        "rights_mode", // added by addCoreFields because RBAC: true
        "created_by",
      ]),
    );
    const nameField = schema.fields.find((f) => f.name === "name");
    expect(nameField?.unique).toBe(true);
  });

  // `hidden: true` here is a security boundary, not cosmetic: the generic
  // GraphQL shared_artifacts query is read-open to any authenticated user,
  // and a public/password share's rights_mode is forced to the "public"
  // sentinel (planShareUpdate), so an un-hidden agent_slots would leak agent
  // ids through that query for exactly the shares /panel's 404-masking
  // exists to protect. Same reason password_hash (two fields up) is hidden.
  test("carries the agent_slots json field, hidden like password_hash", () => {
    const schema = coreSchemas.get().sharedArtifactsSchema();
    const field = schema.fields.find((f) => f.name === "agent_slots");
    expect(field).toMatchObject({ name: "agent_slots", type: "json", hidden: true });
    expect(field?.required).not.toBe(true);
  });
});

describe("shared_artifacts external_access", () => {
  test("is a boolean defaulting to false, not hidden-required", () => {
    const f = coreSchemas.get().sharedArtifactsSchema().fields.find((x) => x.name === "external_access");
    expect(f).toMatchObject({ type: "boolean", default: false });
  });
});

describe("transcription_jobs schema (live recording columns)", () => {
  test("declares chunk_count (default 0) and last_chunk_at", () => {
    const schema = coreSchemas.get().transcriptionJobsSchema();
    const chunkCount = schema.fields.find((f) => f.name === "chunk_count");
    const lastChunkAt = schema.fields.find((f) => f.name === "last_chunk_at");
    expect(chunkCount).toMatchObject({ type: "number", default: 0 });
    expect(lastChunkAt).toMatchObject({ type: "date" });
  });

  it("transcription_jobs carries reviewed_at, so review is independent of publication", () => {
    const schema = coreSchemas.get().transcriptionJobsSchema();
    const names = schema.fields.map((f) => f.name);
    expect(names).toContain("reviewed_at");
    expect(names).toContain("saved_item_id");
  });
});

describe("memory_usages schema", () => {
  test("is registered with the usage columns and no RBAC", () => {
    const schema = coreSchemas.get().memoryUsagesSchema();
    expect(schema.name).toEqual({ plural: "memory_usages", singular: "memory_usage" });
    expect(schema.RBAC).toBeFalsy();
    const byName = Object.fromEntries(schema.fields.map((f) => [f.name, f]));
    expect(byName.memory_id).toMatchObject({ type: "uuid", required: true });
    expect(byName.context).toMatchObject({ type: "text", required: true });
    expect(byName.agent).toMatchObject({ type: "text", required: true });
    expect(byName.session).toMatchObject({ type: "text" });
    expect(byName.message_id).toMatchObject({ type: "text", required: true });
    expect(byName.user).toMatchObject({ type: "number" });
    expect(byName.guest).toMatchObject({ type: "boolean", default: false });
    // no RBAC → addCoreFields must not add rights_mode/created_by
    expect(byName.rights_mode).toBeUndefined();
    expect(byName.created_by).toBeUndefined();
  });
});

describe("addCoreFields", () => {
  test("created_by is nullable in the API: item tables store it as text and SDK-created rows have none", () => {
    const schema = addCoreFields({ name: { plural: "x_items", singular: "x_item" }, type: "items", RBAC: true, fields: [] } as any);
    const field = schema.fields.find((f) => f.name === "created_by");
    expect(field).toBeDefined();
    expect(field?.required).toBe(false);
  });
});

describe("memory conflict schemas", () => {
  test("memory_conflicts holds groups and decisions without RBAC", () => {
    const schema = coreSchemas.get().memoryConflictsSchema();
    expect(schema.name).toEqual({ plural: "memory_conflicts", singular: "memory_conflict" });
    expect(schema.RBAC).toBeFalsy();
    const byName = Object.fromEntries(schema.fields.map((f) => [f.name, f]));
    expect(byName.context).toMatchObject({ type: "text", required: true });
    expect(byName.kind).toMatchObject({ type: "text", required: true });
    expect(byName.key).toMatchObject({ type: "text", required: true, unique: true });
    expect(byName.members).toMatchObject({ type: "json", required: true });
    expect(byName.similarity).toMatchObject({ type: "number", required: true });
    expect(byName.reason).toMatchObject({ type: "text" });
    expect(byName.status).toMatchObject({ type: "text", required: true, default: "open" });
    expect(byName.resolution).toMatchObject({ type: "text" });
    expect(byName.resolved_by).toMatchObject({ type: "number" });
    expect(byName.resolved_at).toMatchObject({ type: "date" });
    expect(byName.merged_into).toMatchObject({ type: "uuid" });
    expect(byName.scanned_at).toMatchObject({ type: "date", required: true });
    expect(byName.created_by).toBeUndefined();
  });
  test("memory_judgements remembers judged pairs", () => {
    const schema = coreSchemas.get().memoryJudgementsSchema();
    expect(schema.name).toEqual({ plural: "memory_judgements", singular: "memory_judgement" });
    const byName = Object.fromEntries(schema.fields.map((f) => [f.name, f]));
    expect(byName.context).toMatchObject({ type: "text", required: true });
    expect(byName.key).toMatchObject({ type: "text", required: true, unique: true });
    expect(byName.verdict).toMatchObject({ type: "text", required: true });
    expect(byName.reason).toMatchObject({ type: "text" });
    expect(byName.judged_at).toMatchObject({ type: "date", required: true });
  });
  test("memory_conflict_scans keeps one dated row per base", () => {
    const schema = coreSchemas.get().memoryConflictScansSchema();
    expect(schema.name).toEqual({ plural: "memory_conflict_scans", singular: "memory_conflict_scan" });
    expect(schema.RBAC).toBeFalsy();
    const byName = Object.fromEntries(schema.fields.map((f) => [f.name, f]));
    expect(byName.context).toMatchObject({ type: "text", required: true, unique: true });
    expect(byName.scanned_at).toMatchObject({ type: "date", required: true });
    for (const field of ["open", "judged", "unjudged", "skipped"]) expect(byName[field]).toMatchObject({ type: "number" });
  });
});

describe("context_projections schema", () => {
  test("holds one fitted projection per context, without RBAC", () => {
    const schema = coreSchemas.get().contextProjectionsSchema();
    expect(schema.name).toEqual({ plural: "context_projections", singular: "context_projection" });
    expect(schema.RBAC).toBeFalsy();
    const byName = Object.fromEntries(schema.fields.map((f) => [f.name, f]));
    expect(byName.context).toMatchObject({ type: "text", required: true, unique: true });
    expect(byName.dims).toMatchObject({ type: "number", required: true });
    expect(byName.components).toMatchObject({ type: "number", required: true });
    expect(byName.mean).toMatchObject({ type: "json", required: true });
    expect(byName.basis).toMatchObject({ type: "json", required: true });
    expect(byName.map).toMatchObject({ type: "json", required: true });
    expect(byName.intercept).toMatchObject({ type: "json", required: true });
    expect(byName.method).toMatchObject({ type: "text", required: true });
    expect(byName.version).toMatchObject({ type: "number", required: true });
    expect(byName.sample_size).toMatchObject({ type: "number" });
    expect(byName.population).toMatchObject({ type: "number" });
    expect(byName.residual).toMatchObject({ type: "number" });
    expect(byName.fitted_at).toMatchObject({ type: "date", required: true });
    expect(byName.created_by).toBeUndefined();
  });
});

describe("context_map_topics", () => {
  it("is registered with the fields the map reads", () => {
    const schema = coreSchemas.get().contextMapTopicsSchema();
    expect(schema.type).toBe("context_map_topics");
    expect(schema.RBAC).toBeFalsy();
    const names = schema.fields.map((f) => f.name);
    for (const field of ["context", "topic_index", "label", "count", "x", "y", "z", "version", "fitted_at"]) {
      expect(names).toContain(field);
    }
    // Many rows per context: a unique context would make a refit fail on the
    // second cluster instead of replacing the set.
    expect(schema.fields.find((f) => f.name === "context")?.unique).toBeFalsy();
    expect(schema.fields.find((f) => f.name === "context")?.index).toBe(true);
  });
});

describe("context_folders schema", () => {
  test("is registered with the expected shape", () => {
    const schema = coreSchemas.get().contextFoldersSchema();
    expect(schema.name.plural).toBe("context_folders");
    expect(schema.name.singular).toBe("context_folder");
    expect(schema.apiWrites).toBe("super_admin");
    expect(schema.RBAC).toBeFalsy();
    const fieldNames = schema.fields.map((f) => f.name);
    expect(fieldNames.slice(0, 5)).toEqual(["name", "description", "icon", "sort_order", "context_ids"]);
    const nameField = schema.fields.find((f) => f.name === "name");
    expect(nameField?.required).toBe(true);
    expect(nameField?.index).toBe(true);
    const contextIdsField = schema.fields.find((f) => f.name === "context_ids");
    expect(contextIdsField?.type).toBe("json");
    expect(contextIdsField?.required).toBe(true);
    // "[]" (a truthy string) makes map-types.ts's json branch emit
    // `.defaultTo("[]")`, so a CreateOne that omits context_ids stores an
    // empty array rather than NULL — required because the generated
    // GraphQL output type is JSON! (non-null).
    expect(contextIdsField?.default).toBe("[]");
    const sortOrderField = schema.fields.find((f) => f.name === "sort_order");
    expect(sortOrderField?.default).toBe(0);
  });
});

describe("context_folders wiring (boot + GraphQL)", () => {
  // Being registered in coreSchemas.get() (tested above) is not enough on its
  // own: src/postgres/init-exulu-db.ts's `up` and src/exulu/routes.ts's
  // createSDL call each build their own explicit list of tables (neither is
  // exported, and `up` needs a live Postgres client, `createExpressRoutes` a
  // whole tool registry — no seam to call either in a unit test), so a table
  // left out of core-schema.ts's neighbours here is never created on boot and
  // never gets the generic GraphQL CRUD, even though it is "registered".
  // shared_artifacts was wired into both in the same way (see git 8bc6628,
  // fc1b70a); this is the same invariant-over-source pattern as
  // init-exulu-db.destructive.test.ts and claim-check/gdpr-paths.test.ts.
  function region(source: string, from: string, to: string): string {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start + from.length);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
  }

  test("init-exulu-db creates the table on boot, like every core table", () => {
    const source = readFileSync(join(__dirname, "init-exulu-db.ts"), "utf8");
    expect(source).toMatch(/\bcontextFoldersSchema,/); // destructured off coreSchemas.get()
    const schemasArray = region(source, "const schemas = [", "];");
    expect(schemasArray).toContain("contextFoldersSchema(),");
  });

  test("routes.ts lists it in the generic GraphQL CRUD (createSDL)", () => {
    const source = readFileSync(join(__dirname, "..", "exulu", "routes.ts"), "utf8");
    expect(source).toMatch(/\bcontextFoldersSchema,/); // destructured off coreSchemas.get()
    const sdlTables = region(source, "const schema = createSDL(", "contexts ?? [],\n    tools,");
    expect(sdlTables).toContain("contextFoldersSchema(),");
  });
});

describe("claim_checks table", () => {
  // No `buildSchemas` helper exists here — coreSchemas.get() reads the
  // licence straight off EXULU_ENTERPRISE_LICENSE (see ee/entitlements.ts),
  // so the gating behaviour is exercised by toggling that env var around the
  // call, then restoring it.
  const originalLicense = process.env.EXULU_ENTERPRISE_LICENSE;

  afterEach(() => {
    if (originalLicense === undefined) {
      delete process.env.EXULU_ENTERPRISE_LICENSE;
    } else {
      process.env.EXULU_ENTERPRISE_LICENSE = originalLicense;
    }
  });

  it("is registered only when the claim-check licence is present", () => {
    process.env.EXULU_ENTERPRISE_LICENSE = "EXULU_EE_test";
    const withLicence = coreSchemas.get();
    expect(typeof withLicence.claimChecksSchema).toBe("function");

    delete process.env.EXULU_ENTERPRISE_LICENSE;
    const withoutLicence = coreSchemas.get();
    expect(withoutLicence.claimChecksSchema).toBeUndefined();
  });

  it("carries the fields the chat reads back", () => {
    process.env.EXULU_ENTERPRISE_LICENSE = "EXULU_EE_test";
    const table = coreSchemas.get().claimChecksSchema!();
    const names = table.fields.map((f) => f.name);
    expect(names).toEqual(expect.arrayContaining(["session", "message_id", "payload", "score_label"]));
    expect(table.fields.find((f) => f.name === "payload")?.type).toBe("json");
    expect(table.fields.find((f) => f.name === "session")?.type).toBe("uuid");
  });

  // name.plural becomes the literal Postgres table name (init-exulu-db.ts's
  // knex.schema.createTable(schema.name.plural, ...)) and name.singular is
  // spliced raw into the GraphQL SDL (`type ${table.name.singular} {`). A
  // space in either is a runtime defect a fields-only test cannot see —
  // this asserts the physical/GraphQL names stay snake_case, matching every
  // other multi-word table (agent_messages, test_cases, job_results, ...).
  it("names the table snake_case, not spaced", () => {
    process.env.EXULU_ENTERPRISE_LICENSE = "EXULU_EE_test";
    const table = coreSchemas.get().claimChecksSchema!();
    expect(table.name.plural).toBe("claim_checks");
    expect(table.name.singular).toBe("claim_check");
  });

  it("is kept off the auto-CRUD GraphQL surface pending a verified read-scoping story", () => {
    process.env.EXULU_ENTERPRISE_LICENSE = "EXULU_EE_test";
    const table = coreSchemas.get().claimChecksSchema!();
    expect(table.graphql).toBe(false);
  });
});

describe("agent_sessions schema (chat list activity)", () => {
  test("carries the three nullable timestamps a chat list reads", () => {
    const schema = coreSchemas.get().agentSessionsSchema();
    for (const name of ["generating_since", "last_answer_at", "last_seen_at"]) {
      expect(schema.fields.find((f) => f.name === name)).toMatchObject({
        type: "date",
        required: false,
      });
    }
  });

  test("leaves them null for existing sessions, so nothing backfills as unread", () => {
    const schema = coreSchemas.get().agentSessionsSchema();
    for (const name of ["generating_since", "last_answer_at", "last_seen_at"]) {
      expect(schema.fields.find((f) => f.name === name)).not.toHaveProperty("default");
    }
  });
});
