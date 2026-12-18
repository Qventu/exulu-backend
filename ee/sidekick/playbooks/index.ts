import { AGENT_SETTINGS } from "./agent-settings";
import { METHOD } from "./method";
import { READING_THE_INSTANCE } from "./reading-the-instance";
import { TESTING_AND_SCHEDULING } from "./testing-and-scheduling";

export type PlaybookName = "method" | "reading-the-instance" | "agent-settings" | "testing-and-scheduling";

export type Playbook = { title: string; summary: string; body: string };

/** The Sidekick's know-how, loaded on demand through sidekick_playbook. */
export const PLAYBOOKS: Record<PlaybookName, Playbook> = {
  method: {
    title: "The method",
    summary:
      "How to plan an agent: the thirteen points (knowledge to evals), drafting a plan, building nothing before approval, what to say about parts you cannot build yet, and how to improve an existing agent from the feedback people gave it.",
    body: METHOD,
  },
  "reading-the-instance": {
    title: "Reading the instance",
    summary:
      "Ready-made sidekick_read queries for agents, tools, skills, knowledge bases, memory bases, roles, users, models, variables, test sets, test runs, routines and the feedback an agent got (with the conversations behind it), and the rule to reuse before building.",
    body: READING_THE_INSTANCE,
  },
  "agent-settings": {
    title: "Agent settings",
    summary:
      "What each change key of sidekick_agent_create and sidekick_agent_update does, in the editor's words (including the knowledge base editor), the known limitations, and what is out of reach in this release.",
    body: AGENT_SETTINGS,
  },
  "testing-and-scheduling": {
    title: "Testing and scheduling",
    summary:
      "How to test an agent (good test cases, what a run costs and lets the agent do, reading results, one change at a time, running again) and how to set up routines: steps, placeholders, queue, schedule, automatic approval and the e-mail trigger.",
    body: TESTING_AND_SCHEDULING,
  },
};
