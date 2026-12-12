import type { ExuluSkill } from "@EXULU_TYPES/skill";

/**
 * The chat system prompt, built only from content that is stable across the turns of a
 * session, so the prompt prefix is byte-identical from turn to turn and provider prompt
 * caching can work. Volatile content (clock, memory recall, session-file listing, answer
 * language) is not part of it: it travels in the per-turn context block (turn-context.ts),
 * stored on the user message.
 *
 * The strings below were moved out of generateStream unchanged, including the whitespace
 * inside the template literals.
 */
export type SystemPromptParts = {
    instructions?: string;
    personalPrompt?: string;
    skillsBlock?: string;
    /** The static "Session files" paragraph, without the per-turn listing. */
    sessionFilesIntro?: string;
    createProjectPrompt?: string;
    approvalGuardrail: string;
    credentialGuardrail?: string;
    contextCitationBlock?: string;
    webCitationBlock?: string;
};

export const DEFAULT_INSTRUCTIONS =
    "You are a helpful assistant. When you use a tool to answer a question do not explicitly comment on the result of the tool call unless the user has explicitly you to do something with the result.";

export function buildSkillsBlock(currentSkills: Pick<ExuluSkill, "name" | "description">[]): string {
    // Render each skill as a bulleted name + description block. Listing only
    // names (the previous shape) hides what each skill is FOR — the model
    // could see a skill named "Docx" but not realise it knows how to produce
    // valid .docx files, and would fall back to writeFile with raw markdown.
    const skillsList = currentSkills
        .map((skill) => {
            const description = (skill.description ?? "").trim();
            return description
                ? `        - ${skill.name}: ${description}`
                : `        - ${skill.name}`;
        })
        .join("\n");

    return `
        Skills are enabled for this session.

        CRITICAL — Skills are NOT tools. You cannot invoke a skill by calling its name as a tool.
        Skills are folders of instructions and scripts on the session filesystem. To "use a skill"
        means: read its SKILL.md with the readFile tool, follow the instructions inside it, and run
        any scripts it references with the bash tool. The list of skills below is reference material,
        not a tool catalogue — your callable tools are ONLY the ones declared in the tools list of
        this request (readFile, writeFile, bash, plus whatever else is registered). Trying to call a
        skill name as a tool will fail with "Model tried to call unavailable tool".

        Skills are stored in the skills/ folder of the session sandbox and are always structured like:

        skills/<skill_name>/SKILL.md
        skills/<skill_name>/scripts/
        skills/<skill_name>/assets/
        skills/<skill_name>/ ... any other files needed to follow the skill's instructions

        Available skills (name: description):
${skillsList}

        How to use a skill (the only correct workflow):
          1. Decide which skill matches the user's request based on the descriptions above. The user
             does not always name the skill explicitly — match on intent.
          2. Call readFile with path "skills/<skill_name>/SKILL.md" and read the instructions.
          3. Follow those instructions step by step. They may direct you to readFile other files in
             the skill folder, write working files with writeFile, and run scripts via bash.
          4. Produce the final output the user asked for.

        Specifically:
        - When the user asks for output in a specialized file format (.docx, .xlsx, .pdf, .pptx,
          etc.), check the list above for a skill that produces that format and follow its workflow.
          writeFile alone only writes raw bytes; it cannot construct the binary structure these
          formats require, so the file will not open in the target application.
        - When the user mentions a workflow or domain that matches a skill name or description,
          read that skill's SKILL.md instead of reasoning from scratch.
      `;
}

// Session files: any files the user uploads via the chat side panel land
// in the working directory at their original filename, alongside files
// produced by your own writeFile / bash artifact mirroring. Mentioning
// this unconditionally so the agent always knows to look at the working
// directory before saying "I can't see any file".
export function buildSessionFilesIntro(scopeSentence: string): string {
    return `
        Session files:
        The user can upload files to this session through a side panel in the chat UI. Any such
        file appears in your working directory by its original filename — list them with \`ls\` or
        read them with the readFile tool. Files you produce yourself (via writeFile or via shell
        commands like \`node create_doc.js\`) live in the same place. ${scopeSentence}

        Note on large outputs: oversized tool outputs and large uploaded documents are automatically
        truncated in the conversation; the FULL content is saved as a session file (named in the
        truncation notice, e.g. tool-output-*.txt). Use the read_session_file tool with offset/limit
        to page through it — do not ask the user to re-upload.
      `;
}

export const APPROVAL_GUARDRAIL = `When a tool execution is not approved by the user, do not retry it unless explicitly asked by the user. ' +
    'Inform the user that the action was not performed.`;

export const CONTEXT_CITATION_BLOCK = `

              When you use a context search tool, you will include references to the items
              retrieved from the tool call result inline in the response using this exact JSON format
              (all on one line, no line breaks):
              {item_name: <item_name>, item_id: <item_id>, context: <context_id>, chunk_id: <chunk_id>, chunk_index: <chunk_index>}

              IMPORTANT formatting rules:
              - Use the exact format shown above, all on ONE line
              - Do NOT use quotes around field names or values
              - Use the context ID from the tool result
              - Include the file/item name, not the full path
              - Separate multiple citations with spaces

              Example: {item_name: document.pdf, item_id: abc123, context: my-context-id, chunk_id: chunk_456, chunk_index: 0}

              The citations will be rendered as interactive badges in the UI.
              `;

export const WEB_CITATION_BLOCK = `
              When you use a web search tool, you will include references to the results of the tool call result inline in the response using this exact JSON format
              (all on one line, no line breaks):
              {url: <url>, title: <title>, snippet: <snippet>}

              IMPORTANT formatting rules:
              - Use the exact format shown above, all on ONE line
              - Do NOT use quotes around field names or values
              - Separate multiple results with spaces

              Example: {url: https://www.google.com, title: Google, snippet: The result of the web search.}
              `;

export function buildSystemPrompt(parts: SystemPromptParts): string {
    let system = parts.instructions || DEFAULT_INSTRUCTIONS;

    const personalPrompt = parts.personalPrompt?.trim();
    if (personalPrompt) {
        system += "\n\nUser preferences:\n" + personalPrompt;
    }

    const rest = [
        parts.skillsBlock,
        parts.sessionFilesIntro,
        parts.createProjectPrompt,
        parts.approvalGuardrail,
        parts.credentialGuardrail,
        parts.contextCitationBlock,
        parts.webCitationBlock,
    ];
    for (const piece of rest) {
        if (piece) system += "\n\n" + piece;
    }
    return system;
}
