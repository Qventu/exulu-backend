/**
 * sidekick_playbook: hands the Sidekick its playbooks on demand. Read-only and
 * static, so it needs no user and no approval.
 */
import { z } from "zod";

import { ExuluTool } from "@SRC/exulu/tool";

import { PLAYBOOKS, type PlaybookName } from "./playbooks";

export type SidekickPlaybookOutput =
  | {
      type: "sidekick_playbook_list";
      playbooks: Array<{ name: PlaybookName; title: string; summary: string }>;
      result: string;
    }
  | { type: "sidekick_playbook"; name: PlaybookName; title: string; result: string }
  | { type: "sidekick_error"; result: string };

const NAMES = Object.keys(PLAYBOOKS) as PlaybookName[];

const isPlaybookName = (name: string): name is PlaybookName => (NAMES as string[]).includes(name);

export const createSidekickPlaybookTool = (): ExuluTool =>
  new ExuluTool({
    id: "sidekick_playbook",
    name: "sidekick_playbook",
    category: "sidekick",
    type: "function",
    config: [],
    needsApproval: false,
    description:
      "Read one of your playbooks: your method for planning agents, the queries for reading the instance, what each agent setting does, and how to test agents and set up routines. Call without a name to list them with a summary; call with a name to get the full text.",
    inputSchema: z.object({
      name: z.string().optional().describe(`The playbook to read: ${NAMES.join(", ")}. Leave out to list them.`),
    }),
    execute: async (params: any): Promise<SidekickPlaybookOutput> => {
      const name = typeof params?.name === "string" ? params.name.trim() : "";
      if (!name) {
        const playbooks = NAMES.map((n) => ({ name: n, title: PLAYBOOKS[n].title, summary: PLAYBOOKS[n].summary }));
        return {
          type: "sidekick_playbook_list",
          playbooks,
          result: playbooks.map((p) => `${p.name}: ${p.summary}`).join("\n"),
        };
      }
      if (!isPlaybookName(name)) {
        return { type: "sidekick_error", result: `Unknown playbook "${name}". Valid names: ${NAMES.join(", ")}.` };
      }
      const playbook = PLAYBOOKS[name];
      return { type: "sidekick_playbook", name, title: playbook.title, result: playbook.body };
    },
  });
