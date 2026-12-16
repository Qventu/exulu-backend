import type { ModelMessage } from "ai";
import { guardToolOutput } from "@SRC/exulu/tool-output-offload";
import {
  COLLAPSE_NOTE,
  COLLAPSE_PREVIEW_CHARS,
  HIT_PREVIEW_CHARS,
  collapseOldToolOutputs,
} from "./collapse-old-tool-outputs";

jest.mock("@SRC/uppy", () => ({ uploadFile: jest.fn(async () => undefined) }));

const user = (text = "hi"): ModelMessage => ({ role: "user", content: text });
const toolMessage = (value: string, toolCallId = "c"): ModelMessage =>
  ({
    role: "tool",
    content: [{ type: "tool-result", toolCallId, toolName: "any_tool", output: { type: "text", value } }],
  }) as ModelMessage;
const rawOf = (m: ModelMessage): string => (m.content as any)[0].output.value;

const BIG = "x".repeat(5000);
/** T turns, each: a user message and a tool message with a big plain output. */
const conversation = (turns: number): ModelMessage[] =>
  Array.from({ length: turns }, (_, i) => [user(`q${i}`), toolMessage(BIG, `c${i}`)]).flat();
/** n further turns with small tool outputs, so they never count as shortened. */
const filler = (n: number): ModelMessage[] =>
  Array.from({ length: n }, (_, i) => [user(`f${i}`), toolMessage("ok", `f${i}`)]).flat();
const shortenedTurns = (out: ModelMessage[]): number[] =>
  out.flatMap((m, i) => (m.role === "tool" && rawOf(m) !== BIG ? [(i - 1) / 2 + 1] : []));

const searchHit = (n: number) => ({
  chunk_content: `content-${n} `.padEnd(900, "."),
  chunk_id: `id-${n}`,
  chunk_index: n,
  item_id: `item-${n}`,
  item_name: `doc-${n}.pdf`,
  context: { id: "ctx", name: "Docs" },
  chunk_metadata: { page: n },
});
const searchOutput = JSON.stringify({ query: "q", chunks: [searchHit(1), searchHit(2), searchHit(3)] });

describe("collapseOldToolOutputs boundary", () => {
  test.each([
    [3, 5, []],
    [3, 6, [1, 2, 3]],
    [3, 8, [1, 2, 3]],
    [3, 9, [1, 2, 3, 4, 5, 6]],
    [1, 3, []],
    [1, 4, [1, 2, 3]],
  ])("keepTurns %i with %i turns shortens turns %j", (keepTurns, turns, expected) => {
    const out = collapseOldToolOutputs(conversation(turns), { keepTurns });
    expect(shortenedTurns(out.messages)).toEqual(expected);
    expect(out.collapsed).toBe(expected.length);
  });

  test("a compaction checkpoint as first user message counts as turn 1", () => {
    const messages = [user("[checkpoint] summary"), toolMessage(BIG, "c0"), ...filler(5)];
    const out = collapseOldToolOutputs(messages, { keepTurns: 3 });
    expect(out.messages[0]).toBe(messages[0]);
    expect(rawOf(out.messages[1]!)).not.toBe(BIG);
    expect(out.collapsed).toBe(1);
  });

  test("an old error output stays an error; a media output is left untouched", () => {
    const withOutput = (output: unknown, id: string): ModelMessage =>
      ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "any_tool", output }] }) as ModelMessage;
    const media = { type: "content", value: [{ type: "text", text: BIG }] };
    const messages = [
      user("q0"),
      withOutput({ type: "error-text", value: BIG }, "e1"),
      withOutput({ type: "error-json", value: { message: BIG } }, "e2"),
      withOutput(media, "m1"),
      ...filler(5),
    ];
    const out = collapseOldToolOutputs(messages, { keepTurns: 3 });
    const outputOf = (i: number) => (out.messages[i]!.content as any)[0].output;
    expect(outputOf(1).type).toBe("error-text");
    expect(outputOf(1).value).toContain(COLLAPSE_NOTE);
    expect(outputOf(1).value.length).toBeLessThan(BIG.length);
    expect(outputOf(2).type).toBe("error-text");
    expect(outputOf(2).value).toContain(COLLAPSE_NOTE);
    expect(out.messages[3]).toBe(messages[3]);
    expect(outputOf(3)).toEqual(media);
    expect(out.collapsed).toBe(2);
  });

  test("tool results before the first user message are left alone", () => {
    const messages = [toolMessage(BIG, "c0"), ...conversation(6)];
    const out = collapseOldToolOutputs(messages, { keepTurns: 3 });
    expect(rawOf(out.messages[0]!)).toBe(BIG);
    expect(out.collapsed).toBe(3);
  });
});

describe("collapseOldToolOutputs shortening", () => {
  const run = (value: string) => {
    const messages = [user(), toolMessage(value), ...filler(5)];
    return { messages, out: collapseOldToolOutputs(messages, { keepTurns: 3 }) };
  };

  test("a search result keeps its citation fields and loses the content", () => {
    const { out } = run(searchOutput);
    const result = JSON.parse(rawOf(out.messages[1]!));
    expect(result.query).toBe("q");
    expect(result.collapsed_note).toBe(COLLAPSE_NOTE);
    expect(result.chunks).toHaveLength(3);
    expect(result.chunks[0]).toEqual({
      collapsed: true,
      chunk_id: "id-1",
      chunk_index: 1,
      item_id: "item-1",
      item_name: "doc-1.pdf",
      context: { id: "ctx", name: "Docs" },
      preview: searchHit(1).chunk_content.slice(0, HIT_PREVIEW_CHARS),
    });
    expect(result.chunks[0].chunk_content).toBeUndefined();
    expect(result.chunks[0].preview).toHaveLength(HIT_PREVIEW_CHARS);
  });

  test("a same_as reference stays as it is", () => {
    const ref = { same_as: "habc", note: "n", chunk_id: "id-9" };
    const { out } = run(JSON.stringify({ chunks: [searchHit(1), ref, searchHit(2), searchHit(3)] }));
    expect(JSON.parse(rawOf(out.messages[1]!)).chunks[1]).toEqual(ref);
  });

  test("another output becomes its first 400 characters plus the note", () => {
    const { out } = run(BIG);
    expect(rawOf(out.messages[1]!)).toBe("x".repeat(COLLAPSE_PREVIEW_CHARS) + " …[" + COLLAPSE_NOTE + "]");
    expect((out.messages[1]!.content as any)[0].output.type).toBe("text");
  });

  test("an output of 1,000 characters is untouched", () => {
    const small = "y".repeat(1000);
    const { messages, out } = run(small);
    expect(out.messages[1]).toBe(messages[1]);
    expect(out.collapsed).toBe(0);
  });

  test("the notice of an offloaded output (real guardToolOutput) keeps its session file name", async () => {
    const guarded = (await guardToolOutput("z".repeat(600_000), {
      toolName: "run_query",
      sessionID: "abc",
      exuluConfig: { fileUploads: {} } as never,
    })) as { sessionFile?: string; notice: string };
    expect(guarded.sessionFile).toMatch(/^tool-output-run_query-[0-9a-f]{8}\.txt$/);
    const messages = [
      user(),
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "o", toolName: "run_query", output: { type: "json", value: guarded } }],
      } as ModelMessage,
      ...filler(5),
    ];
    const out = collapseOldToolOutputs(messages, { keepTurns: 3 });
    const shortened = (out.messages[1]!.content as any)[0].output.value as string;
    expect(out.collapsed).toBe(1);
    expect(shortened).toContain(COLLAPSE_NOTE);
    expect(shortened).toContain("The FULL output is saved as session file");
    expect(shortened).toContain(guarded.sessionFile!);
    expect(shortened).toContain("read_session_file");
  });

  test("a non-text output is measured and shortened as JSON", () => {
    const messages = [
      user(),
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "j", toolName: "t", output: { type: "json", value: { a: "q".repeat(3000) } } }],
      } as ModelMessage,
      ...filler(5),
    ];
    const out = collapseOldToolOutputs(messages, { keepTurns: 3 });
    expect((out.messages[1]!.content as any)[0].output).toEqual({
      type: "text",
      value: JSON.stringify({ a: "q".repeat(3000) }).slice(0, COLLAPSE_PREVIEW_CHARS) + " …[" + COLLAPSE_NOTE + "]",
    });
  });

  test("savedChars is the difference in text length", () => {
    const { out } = run(searchOutput);
    const before = searchOutput.length;
    const after = rawOf(out.messages[1]!).length;
    expect(out.savedChars).toBe(before - after);
  });
});

describe("collapseOldToolOutputs purity", () => {
  test("a second pass changes nothing and saves nothing", () => {
    for (const first of [searchOutput, BIG]) {
      const once = collapseOldToolOutputs([user(), toolMessage(first), ...filler(5)], { keepTurns: 3 });
      const twice = collapseOldToolOutputs(once.messages, { keepTurns: 3 });
      expect(twice.savedChars).toBe(0);
      expect(twice.collapsed).toBe(0);
      expect(twice.messages).toBe(once.messages);
    }
  });

  test("an already shortened search result with collapsed hits and references is unchanged", () => {
    const padding = "f".repeat(1300);
    const shortened = JSON.stringify({
      padding,
      chunks: [{ collapsed: true, chunk_id: "1", preview: "p" }, { same_as: "habc", note: "n" }],
      collapsed_note: COLLAPSE_NOTE,
    });
    const messages = [user(), toolMessage(shortened), ...filler(5)];
    const out = collapseOldToolOutputs(messages, { keepTurns: 3 });
    expect(rawOf(out.messages[1]!)).toBe(shortened);
  });

  test("the input is not mutated", () => {
    const messages = [user(), toolMessage(searchOutput), ...filler(5)];
    const snapshot = JSON.stringify(messages);
    collapseOldToolOutputs(messages, { keepTurns: 3 });
    expect(JSON.stringify(messages)).toBe(snapshot);
  });

  test("nothing to shorten returns the same array", () => {
    const messages = conversation(4);
    expect(collapseOldToolOutputs(messages, { keepTurns: 3 }).messages).toBe(messages);
  });
});
