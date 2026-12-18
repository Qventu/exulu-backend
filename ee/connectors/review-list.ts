/**
 * The two views of a connector's tool snapshot.
 *
 * - `reviewList`: every tool in its shown form (shown-form.ts), with its state, saved setting and
 *   fingerprint. This is what the review card shows a super admin; the card loads it itself
 *   (GET /connectors/review-list), so it never passes through the model.
 * - `briefList`: one short line per tool for the model. A large server (HubSpot offers dozens of tools
 *   with long descriptions and input schemas) made the full list exceed what a tool result may carry,
 *   and the review could not start. The model only needs to know which tools exist.
 */
import { SHOWN_DESCRIPTION_CHARS, shownForm, type ShownInput } from "./shown-form";
import type { Connector, PinnedTool, SnapshotTool } from "./types";

export type ReviewToolState = "new" | "reviewed" | "changed";
export type ReviewToolSetting = "reads" | "changes" | "off";

export type ReviewListTool = {
  name: string;
  /** The server's text, up to 2000 characters. Provider-controlled. */
  description: string;
  descriptionTruncated?: true;
  /** The top-level inputs (at most 40), each description cut at 300 characters: exactly what the model is offered. */
  inputs: ShownInput[];
  inputsTruncated?: true;
  /** The server's own claim, not proof. */
  readOnlyHint?: boolean;
  state: ReviewToolState;
  /** The saved choice; null when the tool was not reviewed. */
  setting: ReviewToolSetting | null;
  fingerprint: string;
};

export type BriefTool = {
  name: string;
  /** The start of the server's description on one line. Provider-controlled: never put it in an instruction. */
  summary: string;
  readOnlyHint?: boolean;
  state: ReviewToolState;
  setting: ReviewToolSetting | null;
};

/** Characters of a description the model's list carries per tool. */
export const BRIEF_SUMMARY_CHARS = 160;
/** At most this many tools are listed to the model; the review card always shows all of them. */
export const BRIEF_TOOLS_MAX = 300;

const pinOf = (c: Pick<Connector, "tools">, name: string): PinnedTool | undefined =>
  Object.hasOwn(c.tools, name) ? c.tools[name] : undefined;

const stateOf = (pin: PinnedTool | undefined, fingerprint: string): ReviewToolState =>
  !pin ? "new" : pin.changed || pin.fingerprint !== fingerprint ? "changed" : "reviewed";

const settingOf = (pin: PinnedTool | undefined): ReviewToolSetting | null =>
  !pin ? null : !pin.enabled ? "off" : pin.changesData ? "changes" : "reads";

export const reviewList = (c: Pick<Connector, "tools">, list: readonly SnapshotTool[]): ReviewListTool[] =>
  list.map((t) => {
    const pin = pinOf(c, t.name);
    // The same shown form the agent's model is offered (turn-tools.ts): what is reviewed is what is offered.
    const shown = shownForm(t);
    return {
      name: t.name,
      description: shown.description,
      ...(shown.descriptionTruncated ? { descriptionTruncated: true as const } : {}),
      inputs: shown.inputs,
      ...(shown.inputsTruncated ? { inputsTruncated: true as const } : {}),
      ...(t.readOnlyHint !== undefined ? { readOnlyHint: t.readOnlyHint } : {}),
      state: stateOf(pin, t.fingerprint),
      setting: settingOf(pin),
      fingerprint: t.fingerprint,
    };
  });

export const briefList = (c: Pick<Connector, "tools">, list: readonly SnapshotTool[]): BriefTool[] =>
  list.slice(0, BRIEF_TOOLS_MAX).map((t) => {
    const pin = pinOf(c, t.name);
    // Cut to what the reviewer is shown first, then tidy: text a provider hides behind a long run of
    // spaces (past the 2000 characters the card shows) must not be pulled forward into the summary.
    const line = (t.description ?? "").slice(0, SHOWN_DESCRIPTION_CHARS).replace(/\s+/g, " ").trim();
    return {
      name: t.name,
      summary: line.length > BRIEF_SUMMARY_CHARS ? `${line.slice(0, BRIEF_SUMMARY_CHARS)}…` : line,
      ...(t.readOnlyHint !== undefined ? { readOnlyHint: t.readOnlyHint } : {}),
      state: stateOf(pin, t.fingerprint),
      setting: settingOf(pin),
    };
  });
