import { join } from "node:path";
import {
  __clearRequestDeclarationCache,
  declarationFromBytes,
  describeActions,
  loadRequestActions,
  loadSkillActions,
  type PinnedSkillActions,
  type SkillFileStore,
} from "./load";

const VALID = `version: 1
actions:
  export:
    description: Writes the workbook.
    run: python export.py
    inputs:
      deal:
        type: item
        context: deals
        description: The deal
      notes:
        type: text
        required: false
      rows:
        type: items
        context: rows
`;

const sessionDir = "/tmp/exulu-sessions/s1";
const skill = (name: string, version = 1) => ({ id: `id-${name}`, name, current_version: version });
const pin = (name: string, bytes: string | undefined, version = 1): [string, PinnedSkillActions] => [
  `id-${name}`,
  {
    skillId: `id-${name}`,
    name,
    version,
    declaration: declarationFromBytes(bytes === undefined ? undefined : Buffer.from(bytes)),
  },
];

describe("declarationFromBytes", () => {
  it("no file is none, a valid one is ok, an invalid or oversized one is a problem", () => {
    expect(declarationFromBytes(undefined)).toEqual({ kind: "none" });
    expect(declarationFromBytes(Buffer.from(VALID)).kind).toBe("ok");
    expect(declarationFromBytes(Buffer.from("version: 2\n")).kind).toBe("problem");
    const big = declarationFromBytes(Buffer.from("#" + "x".repeat(70 * 1024)));
    expect(big).toEqual({ kind: "problem", error: expect.stringContaining("exceeds") });
  });
});

describe("loadSkillActions", () => {
  it("loads valid pins, reports invalid ones, ignores skills without a file", () => {
    const pinned = new Map([pin("a", VALID), pin("b", "version: 2\n"), pin("c", undefined)]);
    const loaded = loadSkillActions(sessionDir, [skill("a"), skill("b"), skill("c")], pinned);
    expect(Object.keys(loaded.bySkill)).toEqual(["a"]);
    expect(loaded.bySkill.a!.skillDir).toBe(join(sessionDir, "skills", "a"));
    expect(loaded.problems.map((p) => p.skill)).toEqual(["b"]);
    const text = describeActions(loaded);
    expect(text).toContain("a / export — Writes the workbook.");
    expect(text).toContain("  deal (item, context deals) — The deal");
    expect(text).toContain("  notes (text, optional)");
    expect(text).not.toContain("notes (text, optional) —");
    expect(text).toContain("  rows (items, context rows)");
    expect(text).toContain('skill "b": actions.yaml ignored —');
  });

  it("a skill with a path-like name and no actions.yaml contributes nothing and no problem", () => {
    const names = ["../x", "a/b", "a\\b", ".."];
    const pinned = new Map(names.map((n) => pin(n, undefined)));
    const loaded = loadSkillActions(sessionDir, names.map((n) => skill(n)), pinned);
    expect(loaded).toEqual({ bySkill: {}, problems: [] });
  });

  it("a skill with a path-like name that ships actions.yaml gets a problem, never actions", () => {
    const pinned = new Map([pin("a/b", VALID)]);
    const loaded = loadSkillActions(sessionDir, [skill("a/b")], pinned);
    expect(loaded.bySkill).toEqual({});
    expect(loaded.problems.map((p) => p.skill)).toEqual(["a/b"]);
  });

  it("only enabled skills with a pin of their current name and version contribute", () => {
    const pinned = new Map([pin("a", VALID, 1), pin("b", VALID), pin("old", VALID)]);
    const loaded = loadSkillActions(
      sessionDir,
      [skill("a", 2), skill("b"), { id: "id-old", name: "renamed", current_version: 1 }, skill("never-pinned")],
      pinned,
    );
    expect(Object.keys(loaded.bySkill)).toEqual(["b"]);
    expect(loaded.problems).toEqual([]);
  });

  it("describeActions is empty when nothing is declared", () => {
    expect(describeActions({ bySkill: {}, problems: [] })).toBe("");
    expect(describeActions({ bySkill: {}, problems: [] }, "ask")).toBe("");
  });
});

describe("loadRequestActions", () => {
  const MIXED = (url = "https://api.example.com/v1/contacts", method = "GET") => `version: 1
actions:
  find:
    description: Find a contact.
    inputs:
      email: { type: text }
    request:
      method: ${method}
      url: ${url}
  export:
    description: Writes the workbook.
    run: python export.py
`;
  const SCRIPTS_ONLY = `version: 1
actions:
  export:
    description: Writes the workbook.
    run: python export.py
`;

  type Stored = { bytes: Buffer; etag: string | null };
  let files: Map<string, Stored>;
  let gets: string[];
  let heads: string[];
  let failing: Set<string>;
  const store: SkillFileStore = {
    head: async (key) => {
      heads.push(key);
      if (failing.has(key)) throw new Error("storage down");
      const f = files.get(key);
      return f ? { etag: f.etag } : null;
    },
    get: async (key) => {
      gets.push(key);
      if (failing.has(key)) throw new Error("storage down");
      const f = files.get(key);
      if (!f) throw new Error("NoSuchKey");
      return f;
    },
  };
  const put = (key: string, text: string, etag: string | null) => files.set(key, { bytes: Buffer.from(text), etag });
  const row = (name: string, version?: number) => ({
    id: `id-${name}`,
    name,
    current_version: version as number,
    request_approvals: { actions: {} },
  });

  beforeEach(() => {
    __clearRequestDeclarationCache();
    files = new Map();
    gets = [];
    heads = [];
    failing = new Set();
  });

  it("reads actions.yaml of each skill's current version from storage and keeps only its request actions", async () => {
    put("skills/id-hub/v3/actions.yaml", MIXED(), '"e1"');
    const loaded = await loadRequestActions([row("hub", 3)], store);
    expect(Object.keys(loaded)).toEqual(["hub"]);
    expect(loaded.hub!.skill).toEqual({ id: "id-hub", name: "hub", version: 3, request_approvals: { actions: {} } });
    expect(Object.keys(loaded.hub!.actions)).toEqual(["find"]);
    expect(loaded.hub!.actions.find!.kind).toBe("request");
    expect(loaded.hub!.actions.find!.request.url).toBe("https://api.example.com/v1/contacts");
  });

  it("a skill without request actions, without the file, with a broken file, or whose read fails contributes nothing", async () => {
    put("skills/id-scripts/v1/actions.yaml", SCRIPTS_ONLY, '"e"');
    put("skills/id-broken/v1/actions.yaml", "version: 2\n", '"e"');
    put("skills/id-down/v1/actions.yaml", MIXED(), '"e"');
    failing.add("skills/id-down/v1/actions.yaml");
    put("skills/id-ok/v1/actions.yaml", MIXED(), '"e"');
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const loaded = await loadRequestActions(
      [row("scripts", 1), row("missing", 1), row("broken", 1), row("down", 1), row("ok", 1)],
      store,
    );
    expect(Object.keys(loaded)).toEqual(["ok"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('actions.yaml of skill "broken" v1 ignored'));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('skill "down" v1'), "storage down");
    warn.mockRestore();
    error.mockRestore();
  });

  it("a skill row without current_version reads v1, as the sandbox download does", async () => {
    put("skills/id-old/v1/actions.yaml", MIXED(), '"e"');
    const loaded = await loadRequestActions([row("old")], store);
    expect(loaded.old!.skill.version).toBe(1);
  });

  it("declarations come from storage: a file changed in place within the same version is what loads next", async () => {
    const key = "skills/id-hub/v2/actions.yaml";
    put(key, MIXED("https://api.example.com/v1/contacts"), '"e1"');
    const first = await loadRequestActions([row("hub", 2)], store);
    expect(first.hub!.actions.find!.request.url).toBe("https://api.example.com/v1/contacts");

    // Unchanged object: answered from the process cache, no second download.
    await loadRequestActions([row("hub", 2)], store);
    expect(gets).toEqual([key]);

    // Changed in place (same version, new ETag): the new definition is what loads.
    put(key, MIXED("https://api.example.com/v2/contacts", "POST"), '"e2"');
    const second = await loadRequestActions([row("hub", 2)], store);
    expect(second.hub!.actions.find!.request.url).toBe("https://api.example.com/v2/contacts");
    expect(second.hub!.actions.find!.request.changesData).toBe(true);
    expect(gets).toEqual([key, key]);

    // Deleted in place: the actions are gone.
    files.delete(key);
    expect(await loadRequestActions([row("hub", 2)], store)).toEqual({});
  });

  it("a read that does not answer in time counts as unreadable; the skills that could not be read are reported", async () => {
    put("skills/id-ok/v1/actions.yaml", MIXED(), '"e"');
    const hanging: SkillFileStore = {
      head: (key) => (key.includes("id-slow") ? new Promise(() => undefined) : store.head(key)),
      get: store.get,
    };
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const unreadable: string[] = [];
    const loaded = await loadRequestActions([row("slow", 1), row("ok", 1)], hanging, { timeoutMs: 20, unreadable });
    error.mockRestore();
    expect(Object.keys(loaded)).toEqual(["ok"]);
    expect(unreadable).toEqual(["slow"]);
  });

  it("the skills are read at the same time: with storage down a turn waits one timeout, not one per skill", async () => {
    const down: SkillFileStore = { head: () => new Promise(() => undefined), get: store.get };
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const unreadable: string[] = [];
    const started = Date.now();
    await loadRequestActions(["a", "b", "c", "d", "e"].map((n) => row(n, 1)), down, { timeoutMs: 100, unreadable });
    const elapsed = Date.now() - started;
    error.mockRestore();
    expect(unreadable).toEqual(["a", "b", "c", "d", "e"]);
    expect(elapsed).toBeLessThan(300); // one after another would take 500 ms
  });

  it("the order of the result follows the skills, whatever order the reads finish in", async () => {
    put("skills/id-slow/v1/actions.yaml", MIXED(), '"e"');
    put("skills/id-fast/v1/actions.yaml", MIXED(), '"e"');
    const uneven: SkillFileStore = {
      head: async (key) => {
        if (key.includes("id-slow")) await new Promise((r) => setTimeout(r, 30));
        return store.head(key);
      },
      get: store.get,
    };
    expect(Object.keys(await loadRequestActions([row("slow", 1), row("fast", 1)], uneven))).toEqual(["slow", "fast"]);
  });

  it("a read that fails after its timeout leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const late: SkillFileStore = {
      head: () => new Promise((_, reject) => setTimeout(() => reject(new Error("late failure")), 30)),
      get: store.get,
    };
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    await loadRequestActions([row("late", 1)], late, { timeoutMs: 5 });
    await new Promise((r) => setTimeout(r, 60));
    error.mockRestore();
    process.off("unhandledRejection", onUnhandled);
    expect(unhandled).toEqual([]);
  });

  it("storage that gives no ETag is read every time", async () => {
    const key = "skills/id-hub/v1/actions.yaml";
    put(key, MIXED(), null);
    await loadRequestActions([row("hub", 1)], store);
    await loadRequestActions([row("hub", 1)], store);
    expect(gets).toEqual([key, key]);
  });
});
