import type { ExuluSkill } from "@EXULU_TYPES/skill";
import { changingActionPhrase } from "@EE/invoke-skills/skill-actions/phrases";
import type { LoadedRequestActions } from "@EE/invoke-skills/skill-actions/load";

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
    artifactUi?: string;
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

/**
 * The skills block for this turn. An agent with file tools (or without any request
 * actions) gets the block above, unchanged. An agent without file tools cannot read
 * a skill's files, so it is told only what it can do: run the skills' request actions
 * with run_skill_action. Pass the request actions only when that tool is registered.
 */
export function skillsBlockFor(p: {
    skills: Pick<ExuluSkill, "name" | "description">[];
    hasFileTools: boolean;
    requestActions: LoadedRequestActions;
    /** Some skill's actions.yaml could not be read from storage this turn. */
    actionsUnavailable?: boolean;
    /** What an action that changes data does this turn (ChangingActions); absent = "refuse", as the tool. */
    changingActions?: "ask" | "auto" | "refuse";
}): string | undefined {
    if (!p.skills.length) return undefined;
    const block =
        p.hasFileTools || Object.keys(p.requestActions).length === 0
            ? buildSkillsBlock(p.skills)
            : buildRequestActionsSkillsBlock(p.skills, p.requestActions, p.changingActions ?? "refuse");
    return p.actionsUnavailable ? `${block}\n        ${SKILL_ACTIONS_UNAVAILABLE}\n      ` : block;
}

export const SKILL_ACTIONS_UNAVAILABLE = "The actions of your skills could not be loaded for this turn.";

/** The agent can work with files: it has the sandbox's readFile or bash. */
export function agentHasFileTools(tools: Record<string, unknown>): boolean {
    return "readFile" in tools || "bash" in tools;
}

function buildRequestActionsSkillsBlock(
    skills: Pick<ExuluSkill, "name" | "description">[],
    requestActions: LoadedRequestActions,
    changingActions: "ask" | "auto" | "refuse",
): string {
    const lines: string[] = [];
    for (const skill of skills) {
        if (!Object.hasOwn(requestActions, skill.name)) continue;
        const description = (skill.description ?? "").trim();
        lines.push(description ? `        - ${skill.name}: ${description}` : `        - ${skill.name}`);
        for (const [name, action] of Object.entries(requestActions[skill.name]!.actions)) {
            const inputs = Object.entries(action.inputs).map(([inputName, input]) => {
                const optional = input.type === "text" && !input.required ? ", optional" : "";
                const about = input.description ? `: ${input.description}` : "";
                return `${inputName} (${input.type}${optional})${about}`;
            });
            const changes = action.request.changesData ? " (changes data)" : "";
            const inputText = inputs.length ? ` Inputs: ${inputs.join("; ")}.` : "";
            lines.push(`          - ${name}${changes}: ${action.description}${inputText}`);
        }
    }

    return `
        Skills are enabled for this session.

        CRITICAL — Skills are NOT tools. You cannot invoke a skill by calling its name as a tool.
        In this session you have no access to the skills' files. What you can do with a skill is
        run its actions: call the run_skill_action tool with the skill's name, the action's name
        and the action's inputs (all text), as listed below. An action sends one request to another
        system and returns its answer. An action marked "(changes data)" changes data in that
        system and ${changingActionPhrase(changingActions)}.

        Available skills and their actions:
${lines.join("\n")}

        Match the user's request to an action by its description; the user does not always name
        the skill. Report what the action answered; when it was refused or is waiting, say so
        and why, in plain words.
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
        parts.artifactUi,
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
