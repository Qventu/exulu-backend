import { AGENT_SETTINGS } from "./agent-settings";
import { METHOD } from "./method";
import { READING_THE_INSTANCE } from "./reading-the-instance";

export type PlaybookName = "method" | "reading-the-instance" | "agent-settings";

export type Playbook = { title: string; summary: string; body: string };

/** The Sidekick's know-how, loaded on demand through sidekick_playbook. */
export const PLAYBOOKS: Record<PlaybookName, Playbook> = {
  method: {
    title: "The method",
    summary:
      "How to plan an agent: the thirteen points (knowledge to evals), drafting a plan, building nothing before approval, and what to say about parts you cannot build yet.",
    body: METHOD,
  },
  "reading-the-instance": {
    title: "Reading the instance",
    summary:
      "Ready-made sidekick_read queries for agents, tools, skills, knowledge bases, memory bases, roles, users, models and variables, and the rule to reuse before building.",
    body: READING_THE_INSTANCE,
  },
  "agent-settings": {
    title: "Agent settings",
    summary:
      "What each change key of sidekick_agent_create and sidekick_agent_update does, in the editor's words, the known limitations, and what is out of reach in this release.",
    body: AGENT_SETTINGS,
  },
};
