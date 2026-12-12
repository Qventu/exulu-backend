import type { ModelMessage } from "ai";
import { dedupeSearchHits, dedupeSearchHitsStep } from "./dedupe-search-hits";
import { createTurnLedger, ledgerStep } from "@SRC/exulu/optimization-ledger";

const hit = (text: string, extra: Record<string, unknown> = {}) => ({
  chunk_content: `${text} `.padEnd(300, "."),
  chunk_id: `id-${text}`,
  chunk_index: 3,
  chunk_metadata: { page: 2 },
  item_id: `item-${text}`,
  item_name: `${text}.pdf`,
  context: { id: "ctx", name: "Docs" },
  ...extra,
});

const toolMessage = (value: unknown, toolCallId = "c"): ModelMessage =>
  ({
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId,
        toolName: "any_search_tool",
        output: { type: "text", value: typeof value === "string" ? value : JSON.stringify({ chunks: value }) },
      },
    ],
  }) as ModelMessage;

const user: ModelMessage = { role: "user", content: "hi" };
const outputOf = (m: ModelMessage, part = 0): any => JSON.parse(((m.content as any)[part].output as any).value);
const rawOf = (m: ModelMessage, part = 0): string => (m.content as any)[part].output.value;

describe("dedupeSearchHits", () => {
  const five = ["a", "b", "c", "d", "e"].map((t) => hit(t));

  test("two searches sharing 2 of 5 hits: the second carries references naming the right positions", () => {
    const first = toolMessage(five, "c1");
    const second = toolMessage([hit("x"), five[3], hit("y"), five[1], hit("z")], "c2");
    const messages = [user, first, second];
    const out = dedupeSearchHits(messages);

    expect(out.replaced).toBe(2);
    expect(out.messages[1]).toBe(first);
    const chunks = outputOf(out.messages[2]!).chunks;
    expect(chunks[1]).toEqual({
      same_as: "hit 4 of search 1 in this conversation",
      note: "Identical to that earlier hit. If it is no longer visible, search again.",
      chunk_id: "id-d",
      item_id: "item-d",
      item_name: "d.pdf",
      chunk_index: 3,
      context: { id: "ctx", name: "Docs" },
    });
    expect(chunks[3].same_as).toBe("hit 2 of search 1 in this conversation");
    expect(chunks[3]).not.toHaveProperty("chunk_content");
    expect(chunks[3]).not.toHaveProperty("chunk_metadata");
    expect(chunks[0].chunk_content).toContain("x");
    expect(chunks[2].chunk_content).toContain("y");
  });

  test("savedChars is the byte difference and nothing is mutated", () => {
    const messages = [user, toolMessage(five, "c1"), toolMessage([five[0], hit("n")], "c2")];
    const before = JSON.stringify(messages);
    const out = dedupeSearchHits(messages);
    expect(JSON.stringify(messages)).toBe(before);
    expect(out.savedChars).toBe(rawOf(messages[2]!).length - rawOf(out.messages[2]!).length);
    expect(out.savedChars).toBeGreaterThan(0);
    expect(out.messages[0]).toBe(messages[0]);
  });

  test("hidden-sources chunks without ids dedupe by content, whitespace trimmed", () => {
    const bare = (text: string) => ({ chunk_content: `${text} `.padEnd(300, ".") });
    const a = bare("secret");
    const messages = [toolMessage([a, bare("other")], "c1"), toolMessage([{ chunk_content: `  ${a.chunk_content}\n` }], "c2")];
    const out = dedupeSearchHits(messages);
    expect(out.replaced).toBe(1);
    expect(outputOf(out.messages[1]!).chunks[0]).toEqual({
      same_as: "hit 1 of search 1 in this conversation",
      note: "Identical to that earlier hit. If it is no longer visible, search again.",
    });
  });

  test("a repeat inside one result is left alone", () => {
    const messages = [toolMessage([hit("a"), hit("b"), hit("a")], "c1")];
    const out = dedupeSearchHits(messages);
    expect(out.replaced).toBe(0);
    expect(out.messages).toBe(messages);
  });

  test("a repeat inside a result of a hit seen in an earlier result: both point at the earlier one", () => {
    const messages = [toolMessage([hit("a")], "c1"), toolMessage([hit("a"), hit("q"), hit("a")], "c2")];
    const chunks = outputOf(dedupeSearchHits(messages).messages[1]!).chunks;
    expect(chunks[0].same_as).toBe("hit 1 of search 1 in this conversation");
    expect(chunks[2].same_as).toBe("hit 1 of search 1 in this conversation");
  });

  test("a hit first seen in search 2 and kept there is the target for search 3", () => {
    const messages = [toolMessage([hit("a")], "c1"), toolMessage([hit("a"), hit("b")], "c2"), toolMessage([hit("b")], "c3")];
    const out = dedupeSearchHits(messages);
    // search 2's "b" is at index 2, search 3 points there; search 2's own "a" is a reference
    expect(outputOf(out.messages[2]!).chunks[0].same_as).toBe("hit 2 of search 2 in this conversation");
  });

  test("three searches, a hit in 1 and 3: the reference names search 1, never a reference", () => {
    const messages = [
      toolMessage([hit("a"), hit("b")], "c1"),
      toolMessage([hit("a"), hit("c")], "c2"),
      toolMessage([hit("d"), hit("a")], "c3"),
    ];
    const out = dedupeSearchHits(messages);
    expect(outputOf(out.messages[1]!).chunks[0].same_as).toBe("hit 1 of search 1 in this conversation");
    expect(outputOf(out.messages[2]!).chunks[1].same_as).toBe("hit 1 of search 1 in this conversation");
  });

  test("a result made only of references still counts as a search", () => {
    const messages = [
      toolMessage([hit("a")], "c1"),
      toolMessage([hit("a")], "c2"),
      toolMessage([hit("z"), hit("a")], "c3"),
    ];
    const once = dedupeSearchHits(messages);
    expect(outputOf(once.messages[1]!).chunks[0].same_as).toContain("search 1");
    expect(outputOf(once.messages[2]!).chunks[1].same_as).toBe("hit 1 of search 1 in this conversation");
    const twice = dedupeSearchHits(once.messages);
    expect(twice.replaced).toBe(0);
    expect(twice.messages).toBe(once.messages);
  });

  test("idempotent: running it on its own output changes nothing", () => {
    const messages = [user, toolMessage(five, "c1"), toolMessage([five[2], hit("n"), five[4]], "c2")];
    const once = dedupeSearchHits(messages);
    const twice = dedupeSearchHits(once.messages);
    expect(twice.replaced).toBe(0);
    expect(twice.savedChars).toBe(0);
    expect(twice.messages).toBe(once.messages);
  });

  test("keeps omitted_hits, omitted_note and the key order of the result", () => {
    const withNote = JSON.stringify({ chunks: [hit("a"), hit("n")], omitted_hits: 2, omitted_note: "left out" });
    const out = dedupeSearchHits([toolMessage([hit("a")], "c1"), toolMessage(withNote, "c2")]);
    const parsed = outputOf(out.messages[1]!);
    expect(Object.keys(parsed)).toEqual(["chunks", "omitted_hits", "omitted_note"]);
    expect(parsed.omitted_hits).toBe(2);
    expect(parsed.omitted_note).toBe("left out");
    expect(rawOf(out.messages[1]!)).toBe(JSON.stringify(parsed));
  });

  test("unparseable text, other output types and other JSON pass through untouched", () => {
    const content = hit("a").chunk_content;
    const messages: ModelMessage[] = [
      toolMessage([hit("a")], "c1"),
      toolMessage("not json {", "c2"),
      toolMessage(JSON.stringify({ chunks: [{ chunk_content: 5 }] }), "c3"),
      toolMessage(JSON.stringify({ chunks: [] }), "c4"),
      toolMessage(JSON.stringify({ rows: [{ chunk_content: content }] }), "c5"),
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "c6", toolName: "t", output: { type: "json", value: { chunks: [hit("a")] } } }],
      } as ModelMessage,
      { role: "assistant", content: [{ type: "text", text: content }] },
    ];
    const out = dedupeSearchHits(messages);
    expect(out.replaced).toBe(0);
    expect(out.messages).toBe(messages);
  });

  test("a reference that would be longer than the hit is not written", () => {
    const tiny = { chunk_content: "ok" };
    const messages = [toolMessage([tiny], "c1"), toolMessage([tiny], "c2")];
    expect(dedupeSearchHits(messages).replaced).toBe(0);
  });

  test("never throws", () => {
    const bad = [{ role: "tool", content: [{ type: "tool-result", output: { type: "text", get value(): string { throw new Error("boom"); } } }] }] as unknown as ModelMessage[];
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    expect(dedupeSearchHits(bad)).toEqual({ messages: bad, savedChars: 0, replaced: 0 });
    jest.restoreAllMocks();
  });
});

describe("dedupeSearchHitsStep", () => {
  const messages = [toolMessage([hit("a"), hit("b")], "c1"), toolMessage([hit("a")], "c2")];

  test("rewrites the messages and registers the saving once per step", async () => {
    const ledger = createTurnLedger();
    const step = dedupeSearchHitsStep(ledger);
    const result = await step({ stepNumber: 0, messages });
    expect(outputOf((result as any).messages[1]).chunks[0].same_as).toContain("search 1");
    ledgerStep(ledger)({ stepNumber: 0 });
    const perStep = ledger.snapshot(true).saved.dedupe_search_hits;
    expect(perStep).toBeGreaterThan(0);
    await step({ stepNumber: 1, messages });
    ledgerStep(ledger)({ stepNumber: 1 });
    expect(ledger.snapshot(true).saved.dedupe_search_hits).toBe(perStep * 2);
  });

  test("a step with nothing to replace returns nothing and resets the amount", async () => {
    const ledger = createTurnLedger();
    const step = dedupeSearchHitsStep(ledger);
    await step({ stepNumber: 0, messages });
    expect(await step({ stepNumber: 1, messages: [messages[0]!] })).toBeUndefined();
    ledgerStep(ledger)({ stepNumber: 1 });
    expect(ledger.snapshot(true).saved).toEqual({});
  });

  test("no messages: nothing happens", async () => {
    expect(await dedupeSearchHitsStep(createTurnLedger())({ stepNumber: 0 })).toBeUndefined();
  });
});
