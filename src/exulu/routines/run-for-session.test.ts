import { routineRunForSession } from "./run-for-session";

const CONFIG = { statuses: [{ key: "new", label: "New" }, { key: "done", label: "Done", done: true }], default: "new" };

/** Minimal knex stand-in over in-memory rows. */
function makeDb(tables: Record<string, any[]>) {
  return ((table: string) => {
    let rows = [...(tables[table] ?? [])];
    const builder: any = {
      where(cond: any) { rows = rows.filter((r) => Object.entries(cond).every(([k, v]) => r[k] === v)); return builder; },
      whereIn(col: string, values: any[]) { rows = rows.filter((r) => values.includes(r[col])); return builder; },
      orderBy(col: string, dir: string) { rows.sort((a, b) => (a[col] < b[col] ? -1 : 1) * (dir === "desc" ? -1 : 1)); return builder; },
      select() { return builder; },
      async first() { return rows[0]; },
    };
    return builder;
  }) as any;
}

const run = (over: any = {}) => ({ id: "jr-1", type: "workflow", workflow: "wf-1", session: "sess-1", state: "completed", createdAt: 1, work_status: "new", ...over });
const tables = {
  job_results: [run(), run({ id: "jr-2", workflow: "wf-2", session: "sess-2" }), run({ id: "jr-3", type: "eval", session: "sess-3" })],
  workflow_templates: [
    { id: "wf-1", name: "Quotes", work_statuses: JSON.stringify(CONFIG) },
    { id: "wf-2", name: "Plain", work_statuses: null },
  ],
};
const readable = (...ids: string[]) => new Map(ids.map((id) => [id, { id, name: id === "wf-1" ? "Quotes" : "Plain", agent: "agent-1" }]));

describe("routineRunForSession", () => {
  it("returns the session's run with the routine's status list", async () => {
    const found = await routineRunForSession(makeDb(tables), "sess-1", readable("wf-1", "wf-2"));
    expect(found?.run).toMatchObject({ id: "jr-1", workflow: "wf-1", workflowName: "Quotes", agent: "agent-1", work_status: "new", session: "sess-1" });
    expect(found?.work_statuses).toEqual(CONFIG);
  });

  it("returns an empty status list for a routine that defines none", async () => {
    const found = await routineRunForSession(makeDb(tables), "sess-2", readable("wf-1", "wf-2"));
    expect(found?.run.id).toBe("jr-2");
    expect(found?.work_statuses).toEqual({ statuses: [], default: null });
  });

  it("is null for a run of a routine the caller may not read", async () => {
    expect(await routineRunForSession(makeDb(tables), "sess-1", readable("wf-2"))).toBeNull();
    expect(await routineRunForSession(makeDb(tables), "sess-1", new Map())).toBeNull();
  });

  it("is null for a session that is not a routine run", async () => {
    expect(await routineRunForSession(makeDb(tables), "sess-3", readable("wf-1", "wf-2"))).toBeNull();
    expect(await routineRunForSession(makeDb(tables), "other", readable("wf-1"))).toBeNull();
    expect(await routineRunForSession(makeDb(tables), undefined, readable("wf-1"))).toBeNull();
  });

  it("takes the newest run when a session carries more than one", async () => {
    const db = makeDb({ ...tables, job_results: [run({ id: "old", createdAt: 1 }), run({ id: "new", createdAt: 5 })] });
    expect((await routineRunForSession(db, "sess-1", readable("wf-1")))?.run.id).toBe("new");
  });
});
