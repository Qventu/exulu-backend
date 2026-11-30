/**
 * Per-agent answer language.
 *
 * An agent whose instructions and knowledge sources are in one language keeps
 * answering in that language whoever asks: a rule in the instructions ("answer
 * in the language of the question") is one line in a long prompt in the other
 * language, and the model has to apply it against everything around it. Measured
 * on a German agent with such a rule, an English question answered after a
 * German search result came back in German 16 times out of 16.
 *
 * So the backend takes the decision off the model: it works out the language of
 * the user's message itself and states it as a fact in the last lines of the
 * system prompt. The same 16 runs with that line came back in English.
 *
 * agents.response_language:
 *   null / "" / "off"  nothing is added (today's behaviour)
 *   "auto"             follow the language of the user's message
 *   a locale ("en")    always that language
 *
 * How the language of a message is worked out, and when it is left open, is in
 * message-language.ts. The line is only added when the language is clear: a
 * wrong line is worse than none.
 */

import { readMessageLanguage } from "./message-language";

type AgentRow = { response_language?: unknown } | undefined | null;

export type ResponseLanguageMode =
  | { kind: "off" }
  | { kind: "auto" }
  | { kind: "fixed"; language: string };

const LOCALE = /^[a-z]{2,3}(-[a-z0-9]{2,8}){0,2}$/i;

const languageName = (locale: string): string | undefined => {
  try {
    const name = new Intl.DisplayNames(["en"], { type: "language" }).of(locale);
    // An unknown code comes back unchanged.
    return name && name.toLowerCase() !== locale.toLowerCase() ? name : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The agent's setting. Anything that is not "auto" or a locale the runtime can
 * name is off: the value ends up in the system prompt, and the column is plain
 * text an API call can write anything into.
 */
export function resolveResponseLanguageMode(agent: AgentRow): ResponseLanguageMode {
  const raw = agent?.response_language;
  if (typeof raw !== "string") return { kind: "off" };
  const value = raw.trim();
  if (!value || value.toLowerCase() === "off") return { kind: "off" };
  if (value.toLowerCase() === "auto") return { kind: "auto" };
  if (!LOCALE.test(value)) return { kind: "off" };
  const language = languageName(value);
  return language ? { kind: "fixed", language } : { kind: "off" };
}

const LANGUAGE_NAME_OVERRIDES: Record<string, string> = { nb: "Norwegian", zh: "Chinese" };

/**
 * The language a message is written in, as a locale ("en", "de", …), or null
 * when it cannot be told. See message-language.ts.
 */
export function detectMessageLanguage(text: string | undefined | null): string | null {
  return readMessageLanguage(text).language;
}

const nameOf = (locale: string): string => LANGUAGE_NAME_OVERRIDES[locale] ?? languageName(locale) ?? locale;

const EXCEPTION =
  "Only if the user explicitly asks for a different language or for a translation, in this message or in their stated preferences, follow that request instead.";

const REPLY_IN = (language: string): string =>
  `Write your entire reply in ${language}, including headings, follow-up questions and refusals, even where your instructions and the knowledge sources are in another language.`;

/**
 * The closing lines of the system prompt that state the answer language, or ""
 * when the agent has the setting off or the language cannot be told.
 *
 * A message whose own language cannot be told (keywords, a product code) takes
 * the language of the most recent earlier message that can. A message that
 * mixes two languages does not: the user is switching or asking for a
 * translation, and what they wrote before says nothing about what they want now.
 */
export function responseLanguageInstruction({
  agent,
  current,
  previousUserTexts,
}: {
  agent: AgentRow;
  current: string | undefined | null;
  /** Earlier user messages of the conversation, oldest first. */
  previousUserTexts: string[];
}): string {
  const mode = resolveResponseLanguageMode(agent);
  if (mode.kind === "off") return "";
  if (mode.kind === "fixed") {
    return `Response language: ${REPLY_IN(mode.language)} Only if the user explicitly asks for a translation into another language, follow that request instead.`;
  }

  const now = readMessageLanguage(current);
  if (now.language) {
    const language = nameOf(now.language);
    return `Response language: The user's latest message is written in ${language}. ${REPLY_IN(language)} ${EXCEPTION}`;
  }
  if (now.mixed) return "";

  for (let i = previousUserTexts.length - 1; i >= 0; i--) {
    const earlier = readMessageLanguage(previousUserTexts[i]).language;
    if (earlier) {
      const language = nameOf(earlier);
      return `Response language: The conversation so far has been in ${language}. ${REPLY_IN(language)} ${EXCEPTION}`;
    }
  }
  return "";
}
