import { agentHasFileTools, buildSkillsBlock, buildSystemPrompt, skillsBlockFor, APPROVAL_GUARDRAIL, type SystemPromptParts } from "./system-prompt";
import type { LoadedRequestActions } from "@EE/invoke-skills/skill-actions/load";

const parts: SystemPromptParts = {
  instructions: "You are the NEWTON agent.",
  personalPrompt: "Answer briefly.",
  skillsBlock: "SKILLS",
  sessionFilesIntro: "FILES INTRO",
  createProjectPrompt: "CREATE PROJECT",
  approvalGuardrail: APPROVAL_GUARDRAIL,
  credentialGuardrail: "CREDENTIALS",
  contextCitationBlock: "CONTEXT CITATIONS",
  webCitationBlock: "WEB CITATIONS",
};

describe("buildSystemPrompt", () => {
  test("the same parts give a byte-identical prompt", () => {
    expect(buildSystemPrompt(parts)).toBe(buildSystemPrompt({ ...parts }));
  });

  test("the prompt contains no clock, memory, listing or language line", () => {
    const prompt = buildSystemPrompt(parts);
    expect(prompt).not.toContain("current time");
    expect(prompt).not.toContain("current date");
    expect(prompt).not.toContain("Files currently in this session");
    expect(prompt).not.toContain("<turn-context>");
  });

  test("order: instructions, personal prompt, skills, files intro, create-project, guardrails, citations", () => {
    const p = buildSystemPrompt({
      instructions: "A",
      personalPrompt: "B",
      skillsBlock: "C",
      sessionFilesIntro: "D",
      createProjectPrompt: "E",
      approvalGuardrail: "F",
      credentialGuardrail: "G",
      contextCitationBlock: "H",
      webCitationBlock: "I",
    });
    const idx = ["A", "B", "C", "D", "E", "F", "G", "H", "I"].map((s) => p.indexOf(s));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((x, y) => x - y)).toEqual(idx);
  });

  test("missing instructions fall back to the existing default sentence", () => {
    expect(buildSystemPrompt({ approvalGuardrail: "F" })).toContain("You are a helpful assistant.");
  });

  test("joins the pieces the way the inline assembly did", () => {
    expect(buildSystemPrompt({ instructions: "A", personalPrompt: "  B  ", approvalGuardrail: "F" })).toBe(
      "A\n\nUser preferences:\nB\n\nF",
    );
  });

  test("a blank personal prompt adds no preferences line", () => {
    expect(buildSystemPrompt({ instructions: "A", personalPrompt: "   ", approvalGuardrail: "F" })).toBe("A\n\nF");
  });
});

describe("skillsBlockFor", () => {
  const skills = [
    { name: "hub", description: "Contacts in the CRM." },
    { name: "docx", description: "Writes Word files." },
  ];
  const action = (description: string, changesData: boolean, inputs: Record<string, unknown>) =>
    ({
      kind: "request",
      description,
      request: { method: changesData ? "POST" : "GET", url: "https://api.example.com/x", headers: {}, query: {}, changesData },
      result: { maxChars: 8000 },
      timeoutSeconds: 30,
      inputs,
    }) as never;
  const requestActions: LoadedRequestActions = {
    hub: {
      skill: { id: "id-hub", name: "hub", version: 1 },
      actions: {
        find_contact: action("Find a contact by e-mail address.", false, {
          email: { type: "text", required: true, description: "The address" },
          limit: { type: "text", required: false },
        }),
        create_contact: action("Create a contact.", true, { email: { type: "text", required: true } }),
      },
    },
  };

  test("the sentence on actions that change data follows the turn's mode", () => {
    const block = (changingActions?: "ask" | "auto" | "refuse") => skillsBlockFor({ skills, hasFileTools: false, requestActions, changingActions })!;
    expect(block("ask")).toContain("changes data in that\n        system and asks the person first.");
    expect(block("auto")).toContain("changes data in that\n        system and runs without asking in this routine.");
    expect(block("refuse")).toContain("changes data in that\n        system and cannot run here because nobody can approve it.");
    // nothing passed: refuse, as the tool itself
    expect(block()).toBe(block("refuse"));
    for (const mode of ["auto", "refuse"] as const) expect(block(mode)).not.toContain("asked to approve");
  });

  test("the system prompt lists request actions when the agent has no file tools, and is unchanged when it has them", () => {
    expect(skillsBlockFor({ skills, hasFileTools: true, requestActions })).toBe(buildSkillsBlock(skills));
    expect(skillsBlockFor({ skills, hasFileTools: false, requestActions: {} })).toBe(buildSkillsBlock(skills));

    const block = skillsBlockFor({ skills, hasFileTools: false, requestActions })!;
    expect(block).toContain("run_skill_action");
    expect(block).toContain("- hub: Contacts in the CRM.");
    expect(block).toContain("- find_contact: Find a contact by e-mail address. Inputs: email (text): The address; limit (text, optional).");
    expect(block).toContain("- create_contact (changes data): Create a contact. Inputs: email (text).");
    // It does not tell the agent to read files it cannot read, nor list skills it cannot use.
    for (const absent of ["readFile", "SKILL.md", "bash", "skills/", "docx"]) expect(block).not.toContain(absent);
  });

  test("no skills, no block", () => {
    expect(skillsBlockFor({ skills: [], hasFileTools: false, requestActions })).toBeUndefined();
  });

  test("the block is stable from turn to turn", () => {
    expect(skillsBlockFor({ skills, hasFileTools: false, requestActions })).toBe(
      skillsBlockFor({ skills: [...skills], hasFileTools: false, requestActions: { ...requestActions } }),
    );
  });
});

describe("skill actions that could not be loaded", () => {
  const skills = [{ name: "hub", description: "Contacts in the CRM." }];
  const UNAVAILABLE = "The actions of your skills could not be loaded for this turn.";

  test("the prompt says so in one sentence, with or without file tools, and the block is otherwise unchanged", () => {
    for (const hasFileTools of [true, false]) {
      const block = skillsBlockFor({ skills, hasFileTools, requestActions: {}, actionsUnavailable: true })!;
      expect(block).toContain(UNAVAILABLE);
      expect(block.startsWith(buildSkillsBlock(skills))).toBe(true);
    }
    expect(skillsBlockFor({ skills, hasFileTools: false, requestActions: {} })).not.toContain(UNAVAILABLE);
  });
});

describe("agentHasFileTools", () => {
  test("readFile or bash counts as file tools; neither does not", () => {
    expect(agentHasFileTools({ readFile: {}, writeFile: {}, bash: {} })).toBe(true);
    expect(agentHasFileTools({ bash: {} })).toBe(true);
    expect(agentHasFileTools({ readFile: {} })).toBe(true);
    expect(agentHasFileTools({ writeFile: {}, run_skill_action: {} })).toBe(false);
  });
});
