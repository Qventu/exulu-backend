import { readFileSync } from "node:fs";
import { join } from "node:path";
import { officeToText } from "./office-text";

const fixture = (name: string) => readFileSync(join(__dirname, "__fixtures__", name));

describe("officeToText", () => {
  it("reads a Word document as flowing text, one table cell per line", async () => {
    const text = await officeToText(fixture("office-text.docx"));

    expect(text).toContain("Wartungsbericht Aufzug FST-2XT");
    expect(text).toContain("Erste Zeile mit Umlauten: äöü ß.");
    // No layout padding and no pipe-drawn grid around the table.
    expect(text).not.toMatch(/ {3,}/);
    expect(text).not.toContain("|");
    expect(text.split("\n").map((l) => l.trim())).toEqual(expect.arrayContaining(["Türsensor", "OK"]));
  });

  it("reads a workbook row by row across sheets", async () => {
    const text = await officeToText(fixture("office-text.xlsx"));

    expect(text.split("\n")).toEqual(["Name\tWert", "Alpha\t1.5", "Beta\t2", "x\ty"]);
  });

  it("rejects bytes that are not a document", async () => {
    await expect(officeToText(Buffer.from("not an office file"))).rejects.toThrow();
  });
});
