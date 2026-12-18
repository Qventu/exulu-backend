/**
 * Guards text shipped under ee/sidekick/ against customer names. Kept under
 * src/__tests__ so the list itself never ships in the npm package. The company
 * name OPEN is matched case-sensitively, so the ordinary word "open" passes;
 * the other names are matched case-insensitively.
 */
const CASE_INSENSITIVE = /algi|newlift|new lift|metzler|mevakipi|ai\.open|sabrina/i;
const CASE_SENSITIVE = /\bOPEN\b/;

/** The first customer name found in `text`, or null. */
export const findCustomerName = (text: string): string | null =>
  text.match(CASE_INSENSITIVE)?.[0] ?? text.match(CASE_SENSITIVE)?.[0] ?? null;
