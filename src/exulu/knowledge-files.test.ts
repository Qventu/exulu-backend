import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as uploads from "@SRC/uppy";
import type { ExuluConfig } from "./app";
import { knowledgeFile, readKnowledgeFile } from "./knowledge-files";

const config = { fileUploads: { s3Bucket: "files", s3prefix: "workspace/" } } as ExuluConfig;
const directory = "files/workspace/global/";

afterEach(() => jest.restoreAllMocks());

it.each([
  "files/workspace/user_99/sales.pdf",
  "files/workspace/global/../private.pdf",
  "files/other/global/report.pdf",
  "other/workspace/global/report.pdf",
  "files/workspace/global/binary.exe",
  "files/workspace/global/image.jpg",
])("refuses a document outside the configured upload location or format (%s)", (key) => {
  expect(() => knowledgeFile(key, "documents", config)).toThrow();
});

it("reads uploaded Office files through the existing document reader", async () => {
  const bytes = jest.spyOn(uploads, "getS3ObjectBytes");
  for (const [file, text] of [
    ["office-text.docx", "Wartungsbericht Aufzug FST-2XT"],
    ["office-text.xlsx", "Alpha\t1.5"],
  ] as const) {
    bytes.mockResolvedValueOnce(readFileSync(join(__dirname, "../utils/__fixtures__", file)));
    expect(await readKnowledgeFile(directory + file, "documents", config)).toContain(text);
    expect(bytes).toHaveBeenLastCalledWith("workspace/global/" + file, config);
  }
});

it("does not feed image or audio bytes into text embeddings", async () => {
  const bytes = jest.spyOn(uploads, "getS3ObjectBytes");
  expect(await readKnowledgeFile(directory + "Photo.JPG", "images", config)).toBe("");
  expect(await readKnowledgeFile(directory + "Notes.wav", "media", config)).toBe("");
  expect(bytes).not.toHaveBeenCalled();
});
