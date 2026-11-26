import { parseOffice } from "officeparser";

/**
 * Plain text of an Office, OpenDocument or PDF file, as the model and the
 * knowledge base receive it.
 *
 * officeparser 8 parses into a document tree and renders text from it. Its
 * default rendering keeps the page layout: tables and PDF pages become
 * space-padded grids, which on a real PDF was 3.6 times the characters for
 * the same words. `preserveLayout: false` gives the flowing text earlier
 * versions produced (table cells on their own lines, spreadsheet rows
 * tab-separated), and image placeholders are left out because nothing
 * downstream can use them.
 *
 * Throws when the bytes are not a format officeparser recognises; callers
 * decide whether that is a fallback or an error.
 */
export const officeToText = async (bytes: Buffer): Promise<string> => {
  const ast = await parseOffice(bytes, { newlineDelimiter: "\n" });
  const { value } = await ast.to("text", {
    includeImages: false,
    textConfig: { preserveLayout: false },
  });
  return String(value);
};
