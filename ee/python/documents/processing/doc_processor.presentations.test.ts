import * as fs from "fs";

jest.mock("@EE/entitlements", () => ({ checkLicense: () => ({ "advanced-document-processing": true }) }));
jest.mock("@SRC/utils/python-executor", () => ({ executePythonScript: jest.fn() }));
jest.mock("@SRC/exulu/resolve-ocr", () => ({ resolveOcr: jest.fn() }));
jest.mock("@SRC/exulu/resolve-model", () => ({ resolveModel: jest.fn(async () => ({ languageModel: {} })) }));
jest.mock("@llamaindex/liteparse", () => ({ LiteParse: jest.fn() }), { virtual: true });
jest.mock("ai", () => ({ generateText: jest.fn(), Output: { object: (x: unknown) => x } }));
jest.mock("@SRC/templates/tools/document-render-helpers", () => ({ convertOfficeToPdf: jest.fn() }));

import { documentProcessor } from "./doc_processor";

const { LiteParse } = require("@llamaindex/liteparse") as { LiteParse: jest.Mock };
const { convertOfficeToPdf } = require("@SRC/templates/tools/document-render-helpers") as { convertOfficeToPdf: jest.Mock };

const PDF = Buffer.from("%PDF-1.4 rendered deck");

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  convertOfficeToPdf.mockResolvedValue(PDF);
});
afterEach(() => jest.restoreAllMocks());

describe("presentations go through the PDF path", () => {
  it.each(["pptx", "ppt", "pptm", "odp"])("renders a .%s to PDF and parses the PDF, not the upload", async (ext) => {
    let parsed: { path: string; bytes: Buffer } | undefined;
    LiteParse.mockImplementation(() => ({
      parse: async (source: string) => {
        parsed = { path: source, bytes: fs.readFileSync(source) };
        return { pages: [{ pageNum: 1, text: "Folie eins" }, { pageNum: 2, text: "Folie zwei" }] };
      },
      screenshot: async () => [],
    }));

    const result = await documentProcessor({ file: Buffer.from("PK deck"), name: `Pitch.${ext}`, config: { processor: { name: "liteparse" } } });

    expect(convertOfficeToPdf).toHaveBeenCalledWith(Buffer.from("PK deck"), `.${ext}`);
    expect(parsed?.path.endsWith("converted.pdf")).toBe(true);
    expect(parsed?.bytes.equals(PDF)).toBe(true);
    expect(result?.map((p) => [p.page, p.content])).toEqual([[1, "Folie eins"], [2, "Folie zwei"]]);
  });

  it("accepts a presentation for the OCR processor instead of refusing the file type", async () => {
    // The OCR path itself is covered elsewhere; here only: the type gate lets it through to the conversion.
    convertOfficeToPdf.mockRejectedValue(new Error("stop after the gate"));
    await expect(documentProcessor({ file: Buffer.from("PK"), name: "a.pptx", config: { processor: { name: "mistral", model: "vertex-ocr" } } })).rejects.toThrow("stop after the gate");
  });

  it("reports a failed conversion instead of returning an empty document", async () => {
    convertOfficeToPdf.mockRejectedValue(new Error("LibreOffice could not convert"));
    await expect(documentProcessor({ file: Buffer.from("PK"), name: "a.pptx", config: { processor: { name: "liteparse" } } })).rejects.toThrow("LibreOffice could not convert");
  });
});
