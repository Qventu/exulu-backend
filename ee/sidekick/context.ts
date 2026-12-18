/**
 * The `sidekickContext` request body field: where the user is in the app when
 * they send a message to the Sidekick. Parsed leniently (a broken context
 * never fails a turn, it is just left out) and turned into a few sentences for
 * the system prompt of that turn.
 */
import { z } from "zod";

import type { SidekickContext } from "./agent-changes";

const entityType = z.enum(["agent", "skill", "context", "routine", "eval_set"]);

/**
 * A string cut to `max` characters. Too long is not broken: one over-long
 * field (a long agent name as the label, say) must not cost the turn its
 * route, language and unsaved-edit list.
 */
const capped = (max: number, min = 0) => z.string().min(min).transform((value) => value.slice(0, max));

export const sidekickContextSchema: z.ZodType<SidekickContext, unknown> = z.object({
  route: capped(500, 1),
  entity: z
    .object({
      type: entityType,
      id: capped(200, 1),
      label: capped(200).optional(),
    })
    .optional(),
  dirty: z
    .array(z.object({ type: entityType, id: capped(200, 1) }))
    .transform((list) => list.slice(0, 50))
    .optional(),
  language: capped(35, 1).optional(),
});

/** The parsed context, or undefined when it is missing or invalid. Never throws. */
export const parseSidekickContext = (raw: unknown): SidekickContext | undefined => {
  const parsed = sidekickContextSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
};

const ENTITY_NOUNS: Record<NonNullable<SidekickContext["entity"]>["type"], string> = {
  agent: "agent",
  skill: "skill",
  context: "knowledge base",
  routine: "routine",
  eval_set: "eval set",
};

/** Sentences for this turn's system prompt; "" without a context. */
export const sidekickContextPrompt = (c?: SidekickContext): string => {
  if (!c) return "";
  const lines = ["## Where the user is", `The user is on the screen ${JSON.stringify(c.route)}.`];
  if (c.entity) {
    const label = c.entity.label ? ` ${JSON.stringify(c.entity.label)}` : "";
    lines.push(`They are looking at the ${ENTITY_NOUNS[c.entity.type]}${label} (id ${JSON.stringify(c.entity.id)}).`);
  }
  if (c.dirty?.length) {
    const items = c.dirty.map((d) => `${d.type} ${JSON.stringify(d.id)}`).join(", ");
    lines.push(
      `They have unsaved edits open for: ${items}. Do not change those until they have saved or discarded their edits.`,
    );
  }
  if (c.language) lines.push(`Reply in this language: ${JSON.stringify(c.language)}.`);
  return lines.join("\n");
};
