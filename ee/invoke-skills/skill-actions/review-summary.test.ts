import type { User } from "@EXULU_TYPES/models/user";

import { reviewDefinitions } from "./approvals";
import { buildRequestReview, reviewSentences } from "./review-summary";
import type { SkillFileStore } from "./load";
import { parseActionsYaml } from "./schema";
import { fingerprintRequest } from "./request";

const YAML = `version: 1
actions:
  lookup:
    description: Look something up
    request:
      method: GET
      url: https://api.example.com/v1/items
      headers:
        Authorization: "Bearer {{key:EXAMPLE_TOKEN}}"
`;
const HOST = "api.example.com";

const user = (over: Record<string, unknown> = {}): User =>
  ({ id: 7, super_admin: false, role: { id: "r", variables: "read" }, ...over }) as unknown as User;
const superAdmin = user({ super_admin: true });

/** Rows by table; every query is a where-filter over them. */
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

const approvedHosts = { config_key: "skill_request_hosts", config_value: JSON.stringify({ hosts: [{ host: HOST, by: "1", at: "x" }] }) };

describe("buildRequestReview", () => {
  it("evaluates an unsaved actions.yaml against no approvals and shows key states without values", async () => {
    const db = makeDb({ variables: [{ name: "EXAMPLE_TOKEN", value: "sekret-value" }], platform_configurations: [approvedHosts] });
    const review = await buildRequestReview(db, { actionsYaml: YAML, user: superAdmin });
    expect(review).not.toBeNull();
    expect(review!.approver).toEqual({ hosts: true, keys: true });
    expect(review!.actions[0]).toMatchObject({ description: "Look something up", path: "/v1/items" });
    expect(review!.actions[0]!.fingerprint).toBe(fingerprintRequest((parseActionsYaml(YAML) as any).actions.lookup.request));
    expect(review!.actions[0]).toMatchObject({
      action: "lookup",
      host: HOST,
      hostApproved: true,
      definitionApproved: false,
      keys: [{ name: "EXAMPLE_TOKEN", granted: false, stored: true }],
      ready: false,
    });
    expect(review!.waiting).toEqual({ hosts: [], keys: ["EXAMPLE_TOKEN"] });
    expect(JSON.stringify(review)).not.toContain("sekret-value");
  });

  it("uses a saved skill's stored approvals and reports an unapproved host as waiting", async () => {
    const parsed = parseActionsYaml(YAML);
    if (!parsed.ok) throw new Error("fixture");
    const def = (parsed.actions.lookup as any).request;
    const { approvals } = reviewDefinitions({ actions: {} }, { lookup: def }, [HOST], superAdmin, "2026-12-17T10:00:00.000Z");
    const db = makeDb({
      skills: [{ id: "s1", name: "s", current_version: 1, request_approvals: JSON.stringify(approvals) }],
      variables: [{ name: "EXAMPLE_TOKEN" }],
    });
    const review = await buildRequestReview(db, { skillId: "s1", actionsYaml: YAML, user: user() });
    expect(review!.actions[0]).toMatchObject({ definitionApproved: true, hostApproved: false });
    expect(review!.actions[0]!.keys[0]).toMatchObject({ granted: true, stored: true });
    expect(review!.waiting).toEqual({ hosts: [HOST], keys: [] });
  });

  it("reads the current version's file from the store for a saved skill without text", async () => {
    const db = makeDb({ skills: [{ id: "s1", name: "s", current_version: 3 }], variables: [] });
    const store: SkillFileStore = {
      head: jest.fn(async () => ({ etag: null })),
      get: jest.fn(async () => ({ bytes: Buffer.from(YAML), etag: null })),
    };
    const review = await buildRequestReview(db, { skillId: "s1", user: user(), store });
    expect(store.head).toHaveBeenCalledWith("skills/s1/v3/actions.yaml");
    expect(review!.actions).toHaveLength(1);
  });

  it("shows the path as written, placeholders unrendered", async () => {
    const yaml = YAML.replace("/v1/items", "/v1/items/{{input:id}}").replace("actions:\n  lookup:", "actions:\n  lookup:\n    inputs:\n      id:\n        type: text");
    const db = makeDb({ variables: [], platform_configurations: [approvedHosts] });
    const review = await buildRequestReview(db, { actionsYaml: yaml, user: superAdmin });
    expect(review!.actions[0]!.path).toBe("/v1/items/{{input:id}}");
  });

  it("is null without request actions, for an invalid file and for an unknown skill", async () => {
    const db = makeDb({ skills: [{ id: "s1", name: "s", current_version: 1 }] });
    expect(await buildRequestReview(db, { actionsYaml: "version: 1\nactions: {}\n" })).toBeNull();
    expect(await buildRequestReview(db, { actionsYaml: "not: [valid" })).toBeNull();
    expect(await buildRequestReview(db, { skillId: "missing", actionsYaml: YAML })).toBeNull();
  });
});

describe("reviewSentences", () => {
  it("marks a POST declared read-only and asks the reviewer to check it; a GET and a changing POST are not marked", async () => {
    const yaml = `version: 1
actions:
  search:
    description: Search
    request:
      method: POST
      url: https://api.example.com/v1/search
      changes_data: false
      body:
        q: x
  create:
    description: Create
    request:
      method: POST
      url: https://api.example.com/v1/items
  lookup:
    description: Look up
    request:
      method: GET
      url: https://api.example.com/v1/items
`;
    const db = makeDb({ variables: [], platform_configurations: [approvedHosts] });
    const review = (await buildRequestReview(db, { actionsYaml: yaml, user: superAdmin }))!;
    const flag = Object.fromEntries(review.actions.map((a) => [a.action, a.declaredReadOnly]));
    expect(flag).toEqual({ search: true, create: false, lookup: false });
    const sentences = reviewSentences(review);
    expect(sentences).toContain("search is a POST declared read-only: check that it changes nothing.");
    expect(sentences.filter((t) => t.includes("declared read-only"))).toHaveLength(1);
  });

  it("names what is ready and what waits for whom", async () => {
    const db = makeDb({ variables: [], platform_configurations: [] });
    const review = (await buildRequestReview(db, { actionsYaml: YAML, user: user() }))!;
    expect(reviewSentences(review)).toEqual([
      `The address ${HOST} still needs a super admin's approval.`,
      "The key EXAMPLE_TOKEN still needs to be granted by a person who may manage keys.",
      "The key EXAMPLE_TOKEN has not been stored yet.",
    ]);
  });
});
