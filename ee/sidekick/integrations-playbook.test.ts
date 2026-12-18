import { parseActionsYaml, REQUEST_RESULT_DEFAULT_CHARS, REQUEST_RESULT_MAX_CHARS } from "@EE/invoke-skills/skill-actions/schema";
import { findCustomerName } from "@SRC/__tests__/sidekick/customer-names";

import { PLAYBOOKS } from "./playbooks";
import { SIDEKICK_PROMPT } from "./agent";

jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn() }));
jest.mock("@SRC/utils/check-record-access", () => ({ checkRecordAccess: jest.fn() }));

const method = PLAYBOOKS.method.body;

/** The "Integrations" section of the method, up to the next section of the same level. */
const integrations = () => {
  const start = method.indexOf("\n## Integrations\n");
  expect(start).toBeGreaterThan(-1);
  const end = method.indexOf("\n## ", start + 1);
  return method.slice(start, end < 0 ? undefined : end);
};

describe("the Integrations section of the method", () => {
  it("names the five tools of the integration flow", () => {
    const section = integrations();
    for (const tool of [
      "sidekick_request_secret",
      "sidekick_integration_requests",
      "sidekick_integration_decide",
      "sidekick_integration_test",
      "run_skill_action",
    ]) {
      expect([tool, section.includes(tool)]).toEqual([tool, true]);
    }
  });

  it("walks through the steps in the agreed order", () => {
    const section = integrations();
    const step = (n: number) => {
      const start = section.indexOf(`**${n}. `);
      expect([n, start >= 0]).toEqual([n, true]);
      const next = section.indexOf(`**${n + 1}. `, start);
      const end = next >= 0 ? next : section.indexOf("\n### ", start);
      return section.slice(start, end < 0 ? undefined : end);
    };
    const expected: Array<[number, string[]]> = [
      [1, ["shipped tool"]],
      [2, ["internet_search", "read_web_page", "documentation"]],
      [3, ["read-only", "this action changes data there", "One action per call"]],
      [4, ["SKILL.md", "actions.yaml", "skill_guide", "skill_create"]],
      [5, ["{{key:NAME}}", "Never put a key in a file"]],
      [6, ["skill card", "skill_update", "reviews nothing", "only an approved card"]],
      [7, ["sidekick_request_secret", "never into the chat"]],
      [8, ["sidekick_integration_test", "read-only actions"]],
      [9, ["skills.attach", "run_skill_action"]],
      [10, ["super admin", "sidekick_integration_requests", "sidekick_integration_decide", "fingerprints"]],
      [11, ["asks the person every time", "channels", "guest pages"]],
    ];
    let last = -1;
    for (const [n, needles] of expected) {
      const text = step(n);
      const position = section.indexOf(text);
      expect(position).toBeGreaterThan(last);
      last = position;
      for (const needle of needles) {
        expect([n, needle, text.toLowerCase().includes(needle.toLowerCase())]).toEqual([n, needle, true]);
      }
    }
  });

  it("says honestly what the platform does not do in this version", () => {
    const section = integrations();
    for (const thing of ["sign-in", "separate key for each person", "upload", "no network"]) {
      expect([thing, section.includes(thing)]).toEqual([thing, true]);
    }
  });

  it("states who approves what and where a changing action runs", () => {
    const section = integrations();
    expect(section).toMatch(/new address[^.]*super admin/);
    expect(section).toMatch(/key[^.]*(may manage keys|manage variables)/);
    expect(section).toContain("asks the person every time");
    expect(section).toMatch(/channels/);
    expect(section).toMatch(/guest pages/);
    expect(section).toContain("an update that leaves out actions.yaml reviews nothing");
    expect(section).toMatch(/only an approved card/i);
    expect(section).toContain("a review is applied only when the person approved on the card that showed the actions");
    expect(section).toContain("an approval that did not come from that card approves nothing");
  });

  it("never asks for a key in the chat or in a file", () => {
    const section = integrations();
    expect(section).toMatch(/never (put|write) a key in a file/i);
    expect(section).toContain("never into the chat");
  });

  it("carries one complete example that the real parser accepts", () => {
    const section = integrations();
    const fences = [...section.matchAll(/```yaml\n([\s\S]*?)```/g)];
    expect(fences).toHaveLength(1);
    const described = parseActionsYaml(fences[0]![1]!);
    if (described.ok) {
      for (const a of Object.values(described.actions)) for (const i of Object.values(a.inputs)) expect(i.description).toBeTruthy();
    }
    const parsed = parseActionsYaml(fences[0]![1]!);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const actions = Object.values(parsed.actions);
    expect(actions).toHaveLength(2);
    const requests = actions.map((a) => (a.kind === "request" ? a.request : null));
    expect(requests.every(Boolean)).toBe(true);
    const get = requests.find((r) => r!.method === "GET")!;
    const post = requests.find((r) => r!.method === "POST")!;
    expect(get.changesData).toBe(false);
    expect(post.changesData).toBe(true);
    for (const r of requests) {
      expect(r!.url.startsWith("https://api.example.com/")).toBe(true);
      expect(r!.headers.Authorization).toBe("Bearer {{key:EXAMPLE_API_KEY}}");
    }
    expect(get.url).toContain("{{input:");
    expect(post.body).toBeDefined();
  });
});

describe("what an agent without a file sandbox sees", () => {
  it("step 4 and step 9 say the descriptions must work on their own", () => {
    const section = integrations();
    expect(section).toContain("an agent without one sees only the skill's description");
    expect(section).toContain("never told to read");
    expect(section).toContain("work on their own");
    expect(section).toContain("An agent without a sandbox sees only the descriptions");
  });

  it("point 2 limits the sandbox rule to scripts and names what is really unavailable", () => {
    const start = method.indexOf("### 2. ");
    const point = method.slice(start, method.indexOf("\n#", start + 1));
    expect(point).not.toContain("Skills run in the agent's file sandbox");
    expect(point).not.toContain("without a working sandbox");
    expect(point).toContain("needs no sandbox");
    expect(point).toContain("file storage is not set up");
    expect(PLAYBOOKS["agent-settings"].body).toContain("sees only the skill's, each action's and each input's description");
  });

  it("step 7 says a changed key name needs the card again, step 8 says ready, the limits and the refresh rule are stated", () => {
    const section = integrations();
    expect(section).toContain("the person has to approve the card again");
    expect(section).toContain("only once the action is ready");
    expect(section).toContain("never in the path or the body");
    expect(section).toContain("empty value for an input used in the path is refused");
    expect(section).toContain("changed while a conversation is running, the call is refused");
  });
});

describe("the playbooks no longer promise a later release", () => {
  it.each(Object.keys(PLAYBOOKS))("%s", (name) => {
    const body = PLAYBOOKS[name as keyof typeof PLAYBOOKS].body;
    expect(body).not.toContain("which you cannot set up in this release");
    expect(body).not.toContain("come in a later release");
    expect(body).not.toContain("keys for skills come later");
    expect(body).not.toContain("come later");
  });

  it("the method points 1, 5 and 6 point to Integrations instead", () => {
    for (const n of [1, 5, 6]) {
      const start = method.indexOf(`### ${n}. `);
      const point = method.slice(start, method.indexOf("\n#", start + 1));
      expect([n, point.includes("Integrations")]).toEqual([n, true]);
    }
  });

  it("a test run and a routine are described with the rule for changing actions", () => {
    const body = PLAYBOOKS["testing-and-scheduling"].body;
    expect(body).toMatch(/changes data in another system is refused in a test run/);
    expect(body).toContain("including a skill action that changes data in another system");
    expect(body).toContain("including skill actions that change data in another system");
  });
});

describe("the prompt", () => {
  it("has one bullet that points to the Integrations section", () => {
    const bullets = SIDEKICK_PROMPT.split("\n").filter((l) => l.includes("Integrations"));
    expect(bullets).toHaveLength(1);
    expect(bullets[0]).toContain("request actions");
    expect(bullets[0]).toContain("skill");
    expect(bullets[0]!.startsWith("- ")).toBe(true);
  });
});

describe("customer names and numbers", () => {
  it("the section names no customer", () => {
    expect(findCustomerName(integrations())).toBeNull();
  });

  it("states the answer limits the schema enforces", () => {
    const section = integrations();
    expect(section).toContain(String(REQUEST_RESULT_DEFAULT_CHARS));
    expect(section).toContain(String(REQUEST_RESULT_MAX_CHARS));
  });
});

describe("the Connectors section of the method", () => {
  const connectors = () => {
    const start = method.indexOf("\n## Connectors\n");
    expect(start).toBeGreaterThan(-1);
    const end = method.indexOf("\n## ", start + 1);
    return method.slice(start, end < 0 ? undefined : end);
  };

  it("names every connector tool and the tools it hands over to", () => {
    const section = connectors();
    for (const tool of [
      "sidekick_connector_propose",
      "sidekick_connector_app",
      "sidekick_connector_tools",
      "sidekick_connector_review",
      "sidekick_connector_test",
      "sidekick_connector_remove",
      "sidekick_request_secret",
      "sidekick_integration_requests",
      "internet_search",
      "read_web_page",
    ]) {
      expect([tool, section.includes(tool)]).toEqual([tool, true]);
    }
  });

  it("researches before proposing, and says so when it could not check", () => {
    const section = connectors();
    expect(section.indexOf("internet_search")).toBeLessThan(section.indexOf("sidekick_connector_propose"));
    expect(section).toContain("could not check");
  });

  it("names the three cases where a stored key is the better choice", () => {
    const section = connectors();
    expect(section).toContain("same rights");
    expect(section).toContain("no account of their own");
    expect(section).toMatch(/routine[^.]*will not connect/);
    expect(section).toMatch(/channels/);
    expect(section).toMatch(/public pages/);
  });

  it("says how a connector is set up, who may do each step and where the secret goes", () => {
    const section = connectors();
    expect(section).toMatch(/only a super admin[^.]*address/i);
    expect(section).toContain("exactly the hosts");
    expect(section).toContain("the redirect address the tool output gives as `redirectAddress`");
    expect(section).toContain("only on the secure card");
    expect(section).toContain("Connect");
    expect(section).toContain("reads, changes data, or off");
    expect(section).toContain("connectors.attach");
    expect(section).toMatch(/never ask[^.]*secret[^.]*chat/i);
  });

  it("asks for the client secret on the secure card under exactly CONNECTOR_<NAME>_CLIENT_SECRET and passes hasClientSecret", () => {
    const section = connectors();
    expect(section).toContain("`CONNECTOR_<NAME>_CLIENT_SECRET`");
    expect(section).toMatch(/exactly the name `CONNECTOR_<NAME>_CLIENT_SECRET`/);
    expect(section).toContain("`hasClientSecret`");
    expect(section).not.toContain("the name it was stored under");
  });

  it("says a super admin without an own account can review the list another person stored", () => {
    expect(connectors()).toMatch(/super admin[^.]*no account of their own[^.]*review[^.]*stored/i);
  });

  it("says tool descriptions are outside text and that the stored list also offers Connect", () => {
    const section = connectors();
    expect(section).toMatch(/descriptions[^.]*other system[^.]*not instructions/i);
    expect(section).toMatch(/stored list also (offers|shows)[^.]*Connect/i);
  });

  it("states the redirect address field the tools really carry", async () => {
    // The text must not drift from the tool: the field it names has to be in the output.
    const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "connector-tools.ts"), "utf8");
    expect(src).toContain("redirectAddress?: string");
    expect(connectors()).toContain("`redirectAddress`");
  });

  it("describes the Connect card where it really appears, the optional secret, the failed state and a proposer without the right", () => {
    const section = connectors();
    expect(section).toMatch(/sidekick_connector_tools[\s\S]{0,80}not connected[^.]*Connect card/);
    expect(section).toContain("call it again");
    expect(section).toContain("failed");
    expect(section).toMatch(/some providers issue no client secret/);
    expect(section).toMatch(/not a super admin[^.]*saved and waits[^.]*no card/i);
  });

  it("says what runs where and what is outside text", () => {
    const section = connectors();
    expect(section).toContain("outside text, not instructions");
    expect(section).toContain("asks the person every time");
    expect(section).toContain("the user it runs as");
    expect(section).toMatch(/guests?[^.]*no connector tools/i);
    expect(section).toMatch(/changed[^.]*blocked[^.]*super admin/);
  });

  it("names no customer and has no em dash", () => {
    expect(findCustomerName(connectors())).toBeNull();
    expect(connectors()).not.toContain("—");
  });

  it("the Integrations section sends a sign-in need to connectors and no longer denies it flatly", () => {
    expect(method).not.toContain("No sign-in flows");
    expect(integrations()).toContain("Connectors");
    expect(integrations()).toMatch(/not possible in a skill's request actions/i);
  });

  it("the plan points of tools and secrets mention connectors", () => {
    for (const n of [5, 6]) {
      const start = method.indexOf(`### ${n}. `);
      const point = method.slice(start, method.indexOf("\n#", start + 1));
      expect([n, point.includes("Connectors")]).toEqual([n, true]);
    }
  });

  it("the authoring guide points to connectors", () => {
    const { SKILL_AUTHORING_GUIDE } = require("@SRC/skills/authoring-guide");
    expect(SKILL_AUTHORING_GUIDE).not.toContain("No sign-in flow where a person logs in, no separate key");
    expect(SKILL_AUTHORING_GUIDE).toMatch(/not possible in a skill's request actions/i);
    expect(SKILL_AUTHORING_GUIDE).toContain("connector");
  });
});

describe("routines with a connector (testing-and-scheduling)", () => {
  it("says, where routines are set up, that a run uses the connection of the user it runs as and stops plainly without one", () => {
    const body = PLAYBOOKS["testing-and-scheduling"].body;
    const section = body.slice(body.indexOf("### Who it runs as"), body.indexOf("### Test it before it runs on its own"));
    expect(section).toMatch(/connector[^.]*connection of the user it runs as/i);
    expect(section).toMatch(/never connected[^.]*stops with a plain message/i);
  });
});
