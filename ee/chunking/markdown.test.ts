import { MarkdownChunker } from "./markdown";

const convert = (text: string) => new MarkdownChunker().convertTablesToText(text);

describe("convertTablesToText", () => {
  it("turns each row into numbered header: value pairs", () => {
    const out = convert(["| Model | Travel | Tokens |", "| --- | --- | --- |", "| Alpha | 100 | 1 |", "| Beta | 120 | 2 |", ""].join("\n"));
    expect(out).toContain("1. Model: Alpha, Travel: 100, Tokens: 1");
    expect(out).toContain("2. Model: Beta, Travel: 120, Tokens: 2");
  });

  // A cell that spans several rows arrives as one value and empty cells below it. Dropping the
  // empty cells moved "120 | 1" under "Model" and "Spring": wrong values under real headers.
  it("keeps every value under its own header when cells span rows", () => {
    const out = convert(
      [
        "| Model | Spring | Wheel | Travel | Tokens |",
        "| --- | --- | --- | --- | --- |",
        "| Alpha | Air | 29 | 100 | 1 |",
        "|  |  |  | 120 | 0 |",
        "|  | Coil | 27.5 | 160 | 2 |",
        "|  |  |  | 170 | 1 |",
        "| Beta | Air | 26 | 80 | 4 |",
        "",
      ].join("\n"),
    );
    expect(out).toContain("1. Model: Alpha, Spring: Air, Wheel: 29, Travel: 100, Tokens: 1");
    expect(out).toContain("2. Model: Alpha, Spring: Air, Wheel: 29, Travel: 120, Tokens: 0");
    expect(out).toContain("3. Model: Alpha, Spring: Coil, Wheel: 27.5, Travel: 160, Tokens: 2");
    expect(out).toContain("4. Model: Alpha, Spring: Coil, Wheel: 27.5, Travel: 170, Tokens: 1");
    expect(out).toContain("5. Model: Beta, Spring: Air, Wheel: 26, Travel: 80, Tokens: 4");
  });

  it("leaves an empty cell in the middle or at the end out, without shifting the rest", () => {
    const out = convert(["| Model | Note | Travel | Extra |", "| --- | --- | --- | --- |", "| Alpha | first | 100 | x |", "| Beta |  | 120 |  |", ""].join("\n"));
    expect(out).toContain("2. Model: Beta, Travel: 120");
    expect(out).not.toContain("Note: 120");
    expect(out).not.toContain("Beta, Note");
  });

  it("does not carry a value past a row that left the column empty", () => {
    const out = convert(["| Model | Spring | Travel |", "| --- | --- | --- |", "| Alpha | Air | 100 |", "| Beta |  | 120 |", "|  |  | 130 |", ""].join("\n"));
    expect(out).toContain("3. Model: Beta, Travel: 130");
  });

  it("skips a header and separator repeated inside the table", () => {
    const out = convert(
      ["| Model | Travel |", "| --- | --- |", "| Alpha | 100 |", "| Model | Travel |", "| --- | --- |", "| Beta | 120 |", ""].join("\n"),
    );
    expect(out).toContain("1. Model: Alpha, Travel: 100");
    expect(out).toContain("2. Model: Beta, Travel: 120");
    expect(out).not.toContain("Model: Model");
    expect(out).not.toContain("---");
  });

  // Seen in a converted PDF: a second table follows the first without a blank line and has more
  // columns. The block failed the column check and stayed raw markdown, both tables.
  it("converts two tables that follow each other directly, each under its own headers", () => {
    const out = convert(
      [
        "| Model | Travel |",
        "| --- | --- |",
        "| Alpha | 100 |",
        "|  | 120 |",
        "|  | Model | Spring | Travel | Max |",
        "| --- | --- | --- | --- | --- |",
        "|  | Beta | Air | 150 | 5 |",
        "|  |  |  | 160 | 4 |",
        "",
        "after",
      ].join("\n"),
    );
    expect(out).toContain("1. Model: Alpha, Travel: 100");
    expect(out).toContain("2. Model: Alpha, Travel: 120");
    expect(out).toContain("1. Model: Beta, Spring: Air, Travel: 150, Max: 5");
    expect(out).toContain("2. Model: Beta, Spring: Air, Travel: 160, Max: 4");
    expect(out).not.toContain("|");
    expect(out).toContain("after");
  });
});
