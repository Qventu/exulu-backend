import { createHash } from "node:crypto";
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

const sha8 = (text: string) => "h" + createHash("sha256").update(text.trim()).digest("hex").slice(0, 8);
const NOTE = (ref: string) =>
  `Identical to the earlier hit with hit_ref ${ref} in this conversation. If that hit is no longer visible, search again.`;

describe("dedupeSearchHits", () => {
  const five = ["a", "b", "c", "d", "e"].map((t) => hit(t));

  test("every hit of every search result gets a stable tag as its first key, repeated or not", () => {
    const messages = [user, toolMessage(five, "c1"), toolMessage([hit("x")], "c2")];
    const out = dedupeSearchHits(messages);
    expect(out.replaced).toBe(0);
    for (const [m, texts] of [[1, five.map((h) => h.chunk_content)], [2, [hit("x").chunk_content]]] as const) {
      const chunks = outputOf(out.messages[m]!).chunks;
      expect(chunks.map((c: any) => Object.keys(c)[0])).toEqual(texts.map(() => "hit_ref"));
      expect(chunks.map((c: any) => c.hit_ref)).toEqual(texts.map(sha8));
    }
    expect(out.messages[0]).toBe(user);
  });

  test("a repeat becomes a reference carrying the tag of the first occurrence", () => {
    const first = toolMessage(five, "c1");
    const second = toolMessage([hit("x"), five[3], hit("y"), five[1], hit("z")], "c2");
    const out = dedupeSearchHits([user, first, second]);

    expect(out.replaced).toBe(2);
    const chunks = outputOf(out.messages[2]!).chunks;
    expect(chunks[1]).toEqual({
      same_as: sha8(five[3]!.chunk_content),
      note: NOTE(sha8(five[3]!.chunk_content)),
      chunk_id: "id-d",
      item_id: "item-d",
      item_name: "d.pdf",
      chunk_index: 3,
      context: { id: "ctx", name: "Docs" },
    });
    expect(chunks[3].same_as).toBe(sha8(five[1]!.chunk_content));
    expect(chunks[3]).not.toHaveProperty("chunk_content");
    expect(chunks[3]).not.toHaveProperty("chunk_metadata");
    expect(chunks[3]).not.toHaveProperty("hit_ref");
    expect(chunks[0].chunk_content).toContain("x");
    expect(chunks[0].hit_ref).toBe(sha8(hit("x").chunk_content));
  });

  test("the first result's bytes do not change when a later result repeats a hit", () => {
    const first = toolMessage(five, "c1");
    const alone = dedupeSearchHits([first]);
    const withRepeat = dedupeSearchHits([first, toolMessage([five[0]!], "c2")]);
    expect(rawOf(withRepeat.messages[0]!)).toBe(rawOf(alone.messages[0]!));
  });

  test("savedChars is net: removed bytes minus the tags it added, never below 0", () => {
    const messages = [user, toolMessage(five, "c1"), toolMessage([five[0]!, hit("n")], "c2")];
    const before = JSON.stringify(messages);
    const out = dedupeSearchHits(messages);
    expect(JSON.stringify(messages)).toBe(before);
    const oldBytes = rawOf(messages[1]!).length + rawOf(messages[2]!).length;
    const newBytes = rawOf(out.messages[1]!).length + rawOf(out.messages[2]!).length;
    expect(out.savedChars).toBe(Math.max(0, oldBytes - newBytes));
    expect(out.savedChars).toBeGreaterThan(0);

    const noRepeat = dedupeSearchHits([toolMessage([hit("p")], "c1")]);
    expect(noRepeat.savedChars).toBe(0);
    expect(outputOf(noRepeat.messages[0]!).chunks[0].hit_ref).toBe(sha8(hit("p").chunk_content));
  });

  test("hidden-sources chunks without ids dedupe by content, whitespace trimmed", () => {
    const bare = (text: string) => ({ chunk_content: `${text} `.padEnd(300, ".") });
    const a = bare("secret");
    const out = dedupeSearchHits([toolMessage([a, bare("other")], "c1"), toolMessage([{ chunk_content: `  ${a.chunk_content}\n` }], "c2")]);
    expect(out.replaced).toBe(1);
    expect(outputOf(out.messages[1]!).chunks[0]).toEqual({ same_as: sha8(a.chunk_content), note: NOTE(sha8(a.chunk_content)) });
  });

  test("a repeat inside one result is left whole (both tagged alike)", () => {
    const out = dedupeSearchHits([toolMessage([hit("a"), hit("b"), hit("a")], "c1")]);
    expect(out.replaced).toBe(0);
    const chunks = outputOf(out.messages[0]!).chunks;
    expect(chunks[2].chunk_content).toBe(chunks[0].chunk_content);
    expect(chunks[2].hit_ref).toBe(chunks[0].hit_ref);
  });

  test("identical text at different positions in two searches: the reference needs no position", () => {
    const out = dedupeSearchHits([toolMessage([hit("p"), hit("q"), hit("a")], "c1"), toolMessage([hit("a"), hit("z")], "c2")]);
    expect(outputOf(out.messages[1]!).chunks[0].same_as).toBe(sha8(hit("a").chunk_content));
  });

  test("a result in between that is not recognised does not disturb anything", () => {
    const base = [toolMessage([hit("a")], "c1"), toolMessage([hit("a"), hit("b")], "c3")];
    const plain = dedupeSearchHits(base);
    const withGap = dedupeSearchHits([
      base[0]!,
      toolMessage(JSON.stringify({ chunks: [] }), "c2a"),
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "c2b", toolName: "t", output: { type: "json", value: { chunks: [] } } }],
      } as ModelMessage,
      base[1]!,
    ]);
    expect(rawOf(withGap.messages[3]!)).toBe(rawOf(plain.messages[1]!));
  });

  test("a hit repeated across three searches always names the first occurrence", () => {
    const out = dedupeSearchHits([toolMessage([hit("a")], "c1"), toolMessage([hit("a")], "c2"), toolMessage([hit("d"), hit("a")], "c3")]);
    const ref = sha8(hit("a").chunk_content);
    expect(outputOf(out.messages[1]!).chunks[0].same_as).toBe(ref);
    expect(outputOf(out.messages[2]!).chunks[1].same_as).toBe(ref);
  });

  test("idempotent: running it on its own output changes nothing", () => {
    const messages = [user, toolMessage(five, "c1"), toolMessage([five[2], hit("n"), five[4]], "c2"), toolMessage([five[2]!], "c3")];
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
    expect(rawOf(out.messages[1]!)).toBe(JSON.stringify(parsed));
  });

  test("results without hits, unparseable text, other output types and other JSON stay byte-identical", () => {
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
    for (let i = 1; i < messages.length; i++) expect(out.messages[i]).toBe(messages[i]);
  });

  test("a collapsed preview is not a search result, so its hits are not targets", () => {
    const collapsed = rawOf(toolMessage([hit("a"), hit("b")], "c1")).slice(0, 400) + " …[older tool output collapsed]";
    const out = dedupeSearchHits([toolMessage(collapsed, "c1"), toolMessage([hit("a")], "c2")]);
    expect(out.replaced).toBe(0);
    expect(outputOf(out.messages[1]!).chunks[0].chunk_content).toBe(hit("a").chunk_content);
  });

  describe("shortened hits (collapsed: true)", () => {
    const shortened = (h: ReturnType<typeof hit>) => ({
      collapsed: true,
      chunk_id: h.chunk_id,
      item_id: h.item_id,
      item_name: h.item_name,
      preview: h.chunk_content.slice(0, 200),
    });

    test("a shortened hit gets no hit_ref, is never a target and passes through unchanged", () => {
      const s = shortened(hit("a"));
      const first = toolMessage([s, hit("b")], "c1");
      const second = toolMessage([hit("a"), hit("b")], "c2");
      const out = dedupeSearchHits([user, first, second]);
      const firstChunks = outputOf(out.messages[1]!).chunks;
      expect(firstChunks[0]).toEqual(s);
      expect(firstChunks[0].hit_ref).toBeUndefined();
      // the full "a" in the second result is not replaced by a reference to the shortened one
      const secondChunks = outputOf(out.messages[2]!).chunks;
      expect(secondChunks[0]).toEqual({ hit_ref: sha8(hit("a").chunk_content), ...hit("a") });
      // "b" is a real repeat of a full hit
      expect(secondChunks[1]).toMatchObject({ same_as: sha8(hit("b").chunk_content) });
      expect(out.replaced).toBe(1);
    });

    test("a later full hit with the same content as a shortened one stays whole and becomes the original", () => {
      const first = toolMessage([shortened(hit("a"))], "c1");
      const second = toolMessage([hit("a")], "c2");
      const third = toolMessage([hit("a")], "c3");
      const out = dedupeSearchHits([user, first, second, third]);
      expect(outputOf(out.messages[2]!).chunks[0]).toEqual({ hit_ref: sha8(hit("a").chunk_content), ...hit("a") });
      expect(outputOf(out.messages[3]!).chunks[0]).toMatchObject({ same_as: sha8(hit("a").chunk_content) });
      expect(out.replaced).toBe(1);
    });

    test("a result made only of shortened hits is returned byte-identical", () => {
      const message = toolMessage(JSON.stringify({ chunks: [shortened(hit("a")), shortened(hit("b"))], collapsed_note: "n" }), "c1");
      const out = dedupeSearchHits([user, message]);
      expect(out.messages[1]).toBe(message);
      expect(out.messages).toEqual([user, message]);
      expect(out.savedChars).toBe(0);
    });

    test("a mix of shortened hits and references is also left alone", () => {
      const ref = { same_as: "habcdef01", note: "n" };
      const message = toolMessage(JSON.stringify({ chunks: [shortened(hit("a")), ref] }), "c1");
      const out = dedupeSearchHits([user, message]);
      expect(out.messages[1]).toBe(message);
    });
  });

  test("a reference longer than the hit is not written", () => {
    const tiny = { chunk_content: "ok" };
    expect(dedupeSearchHits([toolMessage([tiny], "c1"), toolMessage([tiny], "c2")]).replaced).toBe(0);
  });

  test("two different contents sharing a tag: the later one is never replaced, and still gets the tag", () => {
    // A hash that only looks at the first character: "alpha..." and "apple..." collide.
    const weak = (text: string) => createHash("sha256").update(text.trim().slice(0, 1)).digest("hex");
    const alpha = { chunk_content: "alpha ".padEnd(300, ".") };
    const apple = { chunk_content: "apple ".padEnd(300, ".") };
    const messages = [toolMessage([alpha], "c1"), toolMessage([apple, alpha], "c2"), toolMessage([apple], "c3")];
    const out = dedupeSearchHits(messages, { hash: weak });
    const tag = "h" + weak("a").slice(0, 8);
    const second = outputOf(out.messages[1]!).chunks;
    expect(second[0]).toEqual({ hit_ref: tag, ...apple }); // colliding, never replaced
    expect(second[1]).toMatchObject({ same_as: tag }); // the real repeat of alpha is
    expect(outputOf(out.messages[2]!).chunks[0]).toEqual({ hit_ref: tag, ...apple });
    expect(out.replaced).toBe(1);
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
    expect(outputOf((result as any).messages[1]).chunks[0].same_as).toMatch(/^h[0-9a-f]{8}$/);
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
    expect(await step({ stepNumber: 1, messages: [user, toolMessage("no hits here", "c9")] })).toBeUndefined();
    ledgerStep(ledger)({ stepNumber: 1 });
    expect(ledger.snapshot(true).saved).toEqual({});
  });

  test("no messages: nothing happens", async () => {
    expect(await dedupeSearchHitsStep(createTurnLedger())({ stepNumber: 0 })).toBeUndefined();
  });
});
