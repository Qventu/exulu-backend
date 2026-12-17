import { createSkillAuthorTools } from "./skill-author-tools";
import { SKILL_AUTHOR_TOOL_ID } from "./skill-author-config";

jest.mock("@SRC/skills/skill-access", () => ({
  canAccessSkill: jest.fn(async () => true),
  filterReadableSkills: jest.fn(async (_db: any, rows: any[]) => rows),
  resolveSkillByName: jest.fn(async () => ({ id: "s1", name: "hubspot-lookup", current_version: 1 })),
}));
jest.mock("@EE/rbac-update.ts", () => ({ handleRBACUpdate: jest.fn() }));
jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn() }));
jest.mock("@SRC/uppy/index", () => ({
  uploadFile: jest.fn(),
  listS3ObjectsByPrefix: jest.fn(),
  copyS3Object: jest.fn(),
  deleteS3Object: jest.fn(),
  getS3ObjectContent: jest.fn(),
}));

/**
 * The card for a skill whose actions.yaml does not parse cannot be confirmed
 * (the button is disabled), and declining it tells the model nothing. So such a
 * call must not ask at all: it runs, writes nothing and returns the parse error.
 */

// A description with ": " in it, unquoted: what the model wrote in the reported case.
const BROKEN = [
  "version: 1",
  "actions:",
  "  read_deal:",
  "    description: Read one HubSpot deal by its id: name, stage, pipeline, amount.",
  "    inputs:",
  "      deal_id:",
  "        type: text",
  "        description: The id of the deal.",
  "    request:",
  "      method: GET",
  '      url: "https://api.hubapi.com/crm/v3/objects/deals/{{input:deal_id}}"',
].join("\n");

const VALID = BROKEN.replace(
  "description: Read one HubSpot deal by its id: name, stage, pipeline, amount.",
  'description: "Read one HubSpot deal by its id: name, stage, pipeline, amount."',
);

const agent: any = { id: "a1", name: "Writer", tools: [{ id: SKILL_AUTHOR_TOOL_ID, type: "function", name: "Skill author", config: [] }] };
const io = { upload: jest.fn(), list: jest.fn(async () => []), copy: jest.fn(), remove: jest.fn(), read: jest.fn() };
const db: any = () => ({ where: () => ({ first: async () => undefined }), insert: jest.fn() });
const tools = createSkillAuthorTools(agent, { io, db: async () => db } as any);
const tool = (id: string) => tools.find((t) => t.id === id)!;
const asks = (id: string, input: unknown) => tool(id).needsApprovalFn!(input, { toolCallId: "t", messages: [] });
const files = (actions: string) => [
  { path: "SKILL.md", content: "# Steps" },
  { path: "actions.yaml", content: actions },
];

describe("a skill call whose actions.yaml does not parse", () => {
  test("skill_create does not ask, and still asks for a valid or absent actions.yaml", async () => {
    expect(await asks("skill_create", { name: "hubspot-lookup", description: "d", files: files(BROKEN) })).toBe(false);
    expect(await asks("skill_create", { name: "hubspot-lookup", description: "d", files: files(VALID) })).toBe(true);
    expect(await asks("skill_create", { name: "x", description: "d", files: [{ path: "SKILL.md", content: "# Steps" }] })).toBe(true);
    expect(await asks("skill_create", { name: "x" })).toBe(true);
    expect(await asks("skill_create", undefined)).toBe(true);
  });

  test("skill_update does not ask either, also for ./actions.yaml", async () => {
    expect(await asks("skill_update", { skill: "hubspot-lookup", files: [{ path: "./actions.yaml", content: BROKEN }] })).toBe(false);
    expect(await asks("skill_update", { skill: "hubspot-lookup", files: [{ path: "actions.yaml", content: VALID }] })).toBe(true);
    expect(await asks("skill_update", { skill: "hubspot-lookup", files: [{ path: "references/actions.yaml", content: BROKEN }] })).toBe(true);
  });

  test("the unasked call writes nothing and tells the model what to fix", async () => {
    for (const [id, input] of [
      ["skill_create", { name: "new-skill", description: "d", files: files(BROKEN) }],
      ["skill_update", { skill: "hubspot-lookup", files: files(BROKEN) }],
    ] as const) {
      const out = await (tool(id).tool.execute as any)(
        { user: { id: 7 }, exuluConfig: { fileUploads: { s3Bucket: "b" } }, ...input },
        { toolCallId: "t", messages: [] },
      );
      expect(out.type).toBe("skill_error");
      expect(out.result).toContain("actions.yaml is invalid");
      expect(out.result).toContain("double quotes");
    }
    expect(io.upload).not.toHaveBeenCalled();
    expect(io.copy).not.toHaveBeenCalled();
  });

  test("with skip_approval there is still no per-call check", () => {
    const relaxed = createSkillAuthorTools(
      { ...agent, tools: [{ ...agent.tools[0], config: [{ name: "skip_approval", variable: "true", type: "boolean" }] }] },
      { io, db: async () => db } as any,
    ).find((t) => t.id === "skill_create")!;
    expect(relaxed.needsApprovalFn).toBeUndefined();
  });
});
