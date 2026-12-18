/**
 * skillRequestReview: the approval card's preview of host and key states before the
 * person decides. Signed-in users only; a saved skill must be readable; names and
 * states only, never a key value.
 */
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import { canAccessSkill } from "@SRC/skills/skill-access";
import { createSDL } from "./index";

jest.mock("@SRC/skills/skill-access", () => ({
  ...jest.requireActual("@SRC/skills/skill-access"),
  canAccessSkill: jest.fn(),
}));

const stub = (singular: string, plural: string, type: string) =>
  ({ type, name: { singular, plural }, RBAC: false, fields: [{ name: "name", type: "text" }] }) as unknown as ExuluTableDefinition;

const YAML = `version: 1
actions:
  lookup:
    description: Look up
    request:
      method: GET
      url: https://api.example.com/v1/items
      headers:
        Authorization: "Bearer {{key:EXAMPLE_TOKEN}}"
`;

const makeDb = (rows: Record<string, any[]>) => {
  const builder = (table: string) => {
    let crit: Record<string, unknown> = {};
    let inList: [string, unknown[]] | null = null;
    const match = () =>
      (rows[table] ?? []).filter(
        (r) => Object.entries(crit).every(([k, v]) => r[k] === v) && (!inList || inList[1].includes(r[inList[0]])),
      );
    const q: any = {
      where: (c: any) => ((crit = c), q),
      whereIn: (col: string, vals: unknown[]) => ((inList = [col, vals]), q),
      first: async () => match()[0],
      select: async () => match(),
    };
    return q;
  };
  return { from: builder } as any;
};

const resolver = () => {
  const schema = createSDL([stub("transcription_job", "transcription_jobs", "jobs")], [], [], {} as any, []);
  return schema.getQueryType()!.getFields().skillRequestReview!.resolve as (p: any, a: any, c: any) => Promise<any>;
};

const rows = () => ({
  variables: [{ name: "EXAMPLE_TOKEN", value: "sekret-value" }],
  platform_configurations: [],
  skills: [{ id: "s1", name: "Lookup", current_version: 1, request_approvals: null }],
});

beforeEach(() => (canAccessSkill as jest.Mock).mockReset());

describe("skillRequestReview", () => {
  it("returns the states for an unsaved actions.yaml and never a key value", async () => {
    const out = await resolver()(null, { actionsYaml: YAML }, { db: makeDb(rows()), user: { id: 7, role: { variables: "read" } } });
    expect(out.actions[0]).toMatchObject({ action: "lookup", host: "api.example.com", hostApproved: false });
    expect(out.actions[0].fingerprint).toMatch(/\S+/);
    expect(out.actions[0].path).toBe("/v1/items");
    expect(out.actions[0].description).toEqual(expect.any(String));
    expect(out.actions[0].keys).toEqual([{ name: "EXAMPLE_TOKEN", granted: false, stored: true }]);
    expect(out.approver).toEqual({ hosts: false, keys: false });
    expect(JSON.stringify(out)).not.toContain("sekret-value");
  });

  it("needs a signed-in user", async () => {
    await expect(resolver()(null, { actionsYaml: YAML }, { db: makeDb(rows()), user: undefined })).rejects.toThrow(/signed in|Authentication/i);
  });

  it("with a skillId needs read access to that skill; unreadable and unknown both give null", async () => {
    const ctx = { db: makeDb(rows()), user: { id: 7 } };
    (canAccessSkill as jest.Mock).mockResolvedValue(false);
    expect(await resolver()(null, { skillId: "s1", actionsYaml: YAML }, ctx)).toBeNull();
    expect(canAccessSkill).toHaveBeenCalledWith(ctx.db, expect.objectContaining({ id: "s1" }), "read", ctx.user);
    (canAccessSkill as jest.Mock).mockResolvedValue(true);
    expect((await resolver()(null, { skillId: "s1", actionsYaml: YAML }, ctx)).actions).toHaveLength(1);
    expect(await resolver()(null, { skillId: "nope", actionsYaml: YAML }, ctx)).toBeNull();
  });

  it("with a skillName resolves the skill by its exact name, with the same read check; unknown, unreadable or a near name give null", async () => {
    const ctx = { db: makeDb(rows()), user: { id: 7 } };
    (canAccessSkill as jest.Mock).mockResolvedValue(true);
    const byName = await resolver()(null, { skillName: "Lookup", actionsYaml: YAML }, ctx);
    expect(byName.actions).toHaveLength(1);
    expect(canAccessSkill).toHaveBeenCalledWith(ctx.db, expect.objectContaining({ id: "s1", name: "Lookup" }), "read", ctx.user);
    expect(await resolver()(null, { skillName: "lookup", actionsYaml: YAML }, ctx)).toBeNull();
    expect(await resolver()(null, { skillName: "Nope", actionsYaml: YAML }, ctx)).toBeNull();
    // given both, they must name the same skill
    expect((await resolver()(null, { skillId: "s1", skillName: "Lookup", actionsYaml: YAML }, ctx)).actions).toHaveLength(1);
    expect(await resolver()(null, { skillId: "s1", skillName: "Other", actionsYaml: YAML }, ctx)).toBeNull();
    (canAccessSkill as jest.Mock).mockResolvedValue(false);
    expect(await resolver()(null, { skillName: "Lookup", actionsYaml: YAML }, ctx)).toBeNull();
  });

  it("evaluates against the named skill's stored approvals: an approved action shows as approved", async () => {
    const { parseActionsYaml } = jest.requireActual("@EE/invoke-skills/skill-actions/schema");
    const { fingerprintRequest } = jest.requireActual("@EE/invoke-skills/skill-actions/request");
    const def = parseActionsYaml(YAML).actions.lookup.request;
    const stamp = { by: "1", at: "2026-12-17T10:00:00.000Z" };
    const r = rows();
    r.skills[0]!.request_approvals = { actions: { lookup: { fingerprint: fingerprintRequest(def), approved: stamp, keys: {} } } } as any;
    (canAccessSkill as jest.Mock).mockResolvedValue(true);
    const out = await resolver()(null, { skillName: "Lookup", actionsYaml: YAML }, { db: makeDb(r), user: { id: 7 } });
    expect(out.actions[0].definitionApproved).toBe(true);
  });

  it("answers an invalid actions.yaml with an error that carries the parser's message", async () => {
    const ctx = { db: makeDb(rows()), user: { id: 7 } };
    const { parseActionsYaml } = jest.requireActual("@EE/invoke-skills/skill-actions/schema");
    const http = YAML.replace("https://", "http://");
    for (const bad of ["not: [valid", http]) {
      const parsed = parseActionsYaml(bad);
      expect(parsed.ok).toBe(false);
      await expect(resolver()(null, { actionsYaml: bad }, ctx)).rejects.toThrow(`actions.yaml is not valid: ${parsed.error}`);
    }
  });

  it("is null for a valid file with only script actions", async () => {
    const yaml = "version: 1\nactions:\n  go:\n    description: d\n    run: echo hi\n";
    expect(await resolver()(null, { actionsYaml: yaml }, { db: makeDb(rows()), user: { id: 7 } })).toBeNull();
  });

  it("is null without request actions", async () => {
    const out = await resolver()(null, { actionsYaml: "version: 1\nactions: {}\n" }, { db: makeDb(rows()), user: { id: 7 } });
    expect(out).toBeNull();
  });
});
