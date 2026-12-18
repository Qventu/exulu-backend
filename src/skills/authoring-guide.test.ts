import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  ACTION_INPUT_TYPES,
  ACTIONS_FILE,
  MAX_ACTIONS,
  parseActionsYaml,
  REQUEST_RESULT_DEFAULT_CHARS,
  REQUEST_RESULT_MAX_CHARS,
} from "@EE/invoke-skills/skill-actions/schema";
import { readableContextFields } from "@SRC/templates/tools/context-read-tools";
import { ARTIFACTS_BLOCK_HEADER } from "@EE/invoke-skills/artifact-filter";
import {
  ACTIONS_EDIT_NO_EFFECT,
  SKILL_AUTHORING_GUIDE,
  SKILL_FOLDER_READ_ONLY,
  SKILL_FOLDER_READ_ONLY_DEGRADED,
} from "./authoring-guide";

jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn() }));
jest.mock("@SRC/utils/check-record-access", () => ({ checkRecordAccess: jest.fn() }));

test.each([
  ...ACTION_INPUT_TYPES,
  "version",
  "actions",
  "run",
  "inputs",
  "timeout_seconds",
  "EXULU_INPUTS_DIR",
  "EXULU_SKILL_DIR",
  ARTIFACTS_BLOCK_HEADER,
  "run_skill_action",
  "args.json",
  ACTIONS_FILE,
  "get_<context>_item",
])("the guide names %s", (term) => {
  expect(SKILL_AUTHORING_GUIDE).toContain(term);
});

test("the guide says a review applies only to what the approving card showed", () => {
  expect(SKILL_AUTHORING_GUIDE).toContain("A review is applied only when the person approved on the card that showed the actions");
});

test("the example in the guide parses", () => {
  const yaml = SKILL_AUTHORING_GUIDE.match(/```yaml\n([\s\S]*?)```/)![1]!;
  const parsed = parseActionsYaml(yaml);
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    const inputs = Object.values(parsed.actions).flatMap((a) => Object.values(a.inputs).map((i) => i.type));
    expect(new Set(inputs)).toEqual(new Set(ACTION_INPUT_TYPES));
  }
});

test("the numbers the guide states match run_skill_action", () => {
  const source = readFileSync(join(__dirname, "../../ee/invoke-skills/skill-actions/tool.ts"), "utf8");
  const constant = (name: string) => Number(new RegExp(`const ${name} = ([\\d_]+);`).exec(source)![1]!.replace(/_/g, ""));
  expect(SKILL_AUTHORING_GUIDE).toContain(`at most ${constant("TEXT_MAX_CHARS")} characters`);
  expect(SKILL_AUTHORING_GUIDE).toContain(`default limit ${constant("ITEMS_DEFAULT_LIMIT")}, maximum ${constant("ITEMS_MAX_LIMIT")}`);
});

test("the guide states archived items, field defaults and every filter operator", () => {
  const source = readFileSync(join(__dirname, "../templates/tools/context-read-tools.ts"), "utf8");
  const operators = /const SUPPORTED_OPERATORS = \[([^\]]*)\]/.exec(source)![1]!.match(/"(\w+)"/g)!.map((o) => o.replace(/"/g, ""));
  expect(operators.length).toBeGreaterThan(0);
  expect(SKILL_AUTHORING_GUIDE).toContain(`operators ${operators.join(", ")}`);
  expect(SKILL_AUTHORING_GUIDE).toContain("Archived items are included");
  expect(SKILL_AUTHORING_GUIDE).toContain("archived: { eq: false }");
  expect(SKILL_AUTHORING_GUIDE).toContain("storage key");
  const yaml = SKILL_AUTHORING_GUIDE.match(/```yaml\n([\s\S]*?)```/)![1]!;
  expect(yaml).toContain("archived");
  expect(parseActionsYaml(yaml).ok).toBe(true);
});

test("the items default-field sentence matches the code's find defaults", () => {
  const fields = readableContextFields({
    id: "c",
    name: "c",
    fields: [{ name: "price", type: "number" }, { name: "doc", type: "file" }],
  } as any);
  const sentence = /an `items` input returns only ([^;.]*)/.exec(SKILL_AUTHORING_GUIDE)![1]!;
  const defaults = fields.filter((f) => f.findDefault).map((f) => f.name);
  expect(defaults).toEqual(expect.arrayContaining(["id", "updatedAt", "name", "description", "tags", "external_id"]));
  for (const name of defaults.filter((n) => n !== "price")) expect(sentence).toContain(name);
  expect(sentence).toContain("non-file fields");
  for (const excluded of ["createdAt", "rights_mode", "archived", "doc"]) {
    expect(defaults).not.toContain(excluded);
    expect(sentence).not.toContain(excluded);
  }
  // `item` without fields returns every readable field, which includes what items leaves out
  expect(fields.map((f) => f.name)).toEqual(expect.arrayContaining(["createdAt", "rights_mode", "archived", "doc"]));
  const item = /an `item` input without it returns every readable field, including ([^;]*);/.exec(SKILL_AUTHORING_GUIDE)![1]!;
  for (const name of ["createdAt", "rights_mode", "archived", "file fields"]) expect(item).toContain(name);
});

test("the operator restrictions are pinned to the source", () => {
  const source = readFileSync(join(__dirname, "../templates/tools/context-read-tools.ts"), "utf8");
  expect(source).toContain('CONTAINS_UNSUPPORTED_TYPES = new Set(["number", "decimal", "boolean", "date", "uuid"])');
  expect(source).toContain('RANGE_UNSUPPORTED_TYPES = new Set(["json", "uuid"])');
  const fn = /const operatorsForField = [\s\S]*?\n  \}\);/.exec(source)![0];
  expect(fn).toContain('operator === "contains"');
  expect(fn).toContain('operator === "gte" || operator === "lte"');
  expect(fn).toContain('operator === "gt" || operator === "lt"');
  expect(fn.match(/operator ===/g)).toHaveLength(5); // no further restricted operator
  expect(SKILL_AUTHORING_GUIDE).toContain("`contains` is refused on number, decimal, boolean, date and uuid fields, `gte` and `lte` on json and uuid fields (so not on `id`), `gt` and `lt` on every type except number, decimal and date");
});

test("the guide says actions come from the saved version, and the registration never reads them from disk", () => {
  expect(SKILL_AUTHORING_GUIDE).toContain(ACTIONS_EDIT_NO_EFFECT);
  expect(SKILL_AUTHORING_GUIDE).toContain(`takes \`${ACTIONS_FILE}\` from the saved skill version`);
  expect(SKILL_AUTHORING_GUIDE).toContain("it is picked up on the next turn");
  // Backed by: the loader has no file-system access and the registration passes the pinned map.
  const load = readFileSync(join(__dirname, "../../ee/invoke-skills/skill-actions/load.ts"), "utf8");
  expect(load).not.toMatch(/from "node:fs|from "fs|safe-fs/);
  const convert = readFileSync(join(__dirname, "../templates/tools/convert-exulu-tools-to-ai-sdk-tools.ts"), "utf8");
  expect(convert).toMatch(/loadSkillActions\([\s\S]{0,200}sharedSessionSandbox\.skillActions,?\s*\)/);
});

test("the guide says the skill folder is read-only, with the degraded-mode limit, and the sandbox policy says so too", () => {
  expect(SKILL_AUTHORING_GUIDE).toContain(SKILL_FOLDER_READ_ONLY);
  expect(SKILL_AUTHORING_GUIDE).toContain(SKILL_FOLDER_READ_ONLY_DEGRADED);
  // Backed by: the per-session policy denies writes under skills/, the folder exists before
  // the first command, and writeFile refuses it before touching disk (behaviour in
  // create-sandbox.readonly-skills.test.ts; kernel enforcement in its .sandbox variant).
  const source = readFileSync(join(__dirname, "../../ee/invoke-skills/create-sandbox.ts"), "utf8");
  expect(source).toContain("denyWrite: [skillsDirectory],");
  expect(source).toContain("await ensureRealDirectory(sessionDir, 'skills')");
  expect(source).toMatch(/if \(await landsInside\(sessionDir, file\.path, 'skills'\)\) \{\s*throw/);
});

test("the guide documents request actions and still says scripts have no network", () => {
  for (const term of ["request", "{{input:", "{{key:", "changes_data", "result.max_chars", "result.fields", "https://"]) {
    expect([term, SKILL_AUTHORING_GUIDE.includes(term)]).toEqual([term, true]);
  }
  expect(SKILL_AUTHORING_GUIDE).toContain("The sandbox is configured to allow no network access");
  expect(SKILL_AUTHORING_GUIDE).toContain("scripts");
  expect(SKILL_AUTHORING_GUIDE).toContain(`default ${REQUEST_RESULT_DEFAULT_CHARS}, maximum ${REQUEST_RESULT_MAX_CHARS}`);
  expect(SKILL_AUTHORING_GUIDE).toContain(`at most ${MAX_ACTIONS}`);
});

test("the request example in the guide parses and shows a key, an input and a changing action", () => {
  const fences = [...SKILL_AUTHORING_GUIDE.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!);
  expect(fences).toHaveLength(2);
  const parsed = parseActionsYaml(fences[1]!);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  const requests = Object.values(parsed.actions).map((a) => (a.kind === "request" ? a.request : null));
  expect(requests.every(Boolean)).toBe(true);
  expect(requests.some((r) => r!.changesData === false)).toBe(true);
  expect(requests.some((r) => r!.changesData === true)).toBe(true);
  expect(fences[1]).toContain("{{key:");
  expect(fences[1]).toContain("{{input:");
});

test("every yaml example in the guide parses and every input has a description", () => {
  const fences = [...SKILL_AUTHORING_GUIDE.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!);
  expect(fences.length).toBeGreaterThanOrEqual(2);
  for (const yaml of fences) {
    const parsed = parseActionsYaml(yaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) continue;
    for (const action of Object.values(parsed.actions)) {
      for (const [name, input] of Object.entries(action.inputs)) expect([name, !!input.description]).toEqual([name, true]);
    }
  }
});

test("the guide says what an agent without a sandbox sees, and no longer says a missing sandbox hides request actions", () => {
  expect(SKILL_AUTHORING_GUIDE).toContain("An agent without a file sandbox is shown only the skill's description");
  expect(SKILL_AUTHORING_GUIDE).toContain("changed while a conversation is running");
  expect(SKILL_AUTHORING_GUIDE).not.toContain("the agent has no sandbox or the file is invalid");
});
