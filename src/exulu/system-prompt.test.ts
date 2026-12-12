import { buildSystemPrompt, APPROVAL_GUARDRAIL, type SystemPromptParts } from "./system-prompt";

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
