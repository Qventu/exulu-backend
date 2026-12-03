import { recallMemories } from "./recall";

const chunk = { item_id: "m1", item_name: "T", chunk_content: "c" } as any;
const rows = [{ id: "m1", name: "T", information: "Fact", type: "FACT", rights_mode: "private", created_by: 4, createdAt: "2026-09-01", updatedAt: "2026-09-01" }];
const dbFor = (users: any[] = []) => {
  const chain: any = {
    whereIn: jest.fn(() => chain), whereNot: jest.fn(() => chain), select: jest.fn(async () => users.length ? users : rows), where: jest.fn(() => chain),
  };
  return Object.assign(jest.fn(() => chain), { chain });
};
const search = jest.fn(async () => ({ chunks: [chunk] }));
const context: any = { id: "mem", name: "Memory", fields: [], search };
const user: any = { id: 4, role: { id: "r1" } };

beforeEach(() => search.mockClear());

describe("recallMemories", () => {
  it("searches with the user, role and configured limit, and builds the prompt block", async () => {
    const r = await recallMemories({ agent: { id: "a", memory: "mem", memory_config: { retrieval: { limit: 3 } } } as any, contexts: [context], query: "q", user, db: dbFor() });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: "q", user, role: "r1", limit: 3, method: "hybridSearch" }));
    expect(r.memoryItems).toEqual([chunk]);
    expect(r.promptBlock).toContain('item_id: "m1"');
    expect(r.collector?.list()).toHaveLength(1);
  });

  it("skips the search when retrieval is disabled but still returns a collector", async () => {
    const r = await recallMemories({ agent: { id: "a", memory: "mem", memory_config: { retrieval: { enabled: false } } } as any, contexts: [context], query: "q", user, db: dbFor() });
    expect(search).not.toHaveBeenCalled();
    expect(r.promptBlock).toBe("");
    expect(r.collector).toBeDefined();
  });

  it("warns and returns empty when the memory context is missing, and does nothing without agent.memory or query", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const r = await recallMemories({ agent: { id: "a", memory: "gone" } as any, contexts: [context], query: "q", user, db: dbFor() });
    expect(r).toEqual({ collector: undefined, memoryItems: undefined, promptBlock: "" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("gone"));
    warn.mockRestore();
    expect(await recallMemories({ agent: { id: "a" } as any, contexts: [context], query: "q", user, db: dbFor() })).toEqual({ collector: undefined, memoryItems: undefined, promptBlock: "" });
    expect(search).not.toHaveBeenCalled();
  });

  it("warns and returns an empty result without throwing when the search itself rejects", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const failingSearch = jest.fn(async () => { throw new Error("vector store unreachable"); });
    const failingContext: any = { id: "mem", name: "Memory", fields: [], search: failingSearch };
    const r = await recallMemories({ agent: { id: "a", memory: "mem" } as any, contexts: [failingContext], query: "q", user, db: dbFor() });
    expect(r.memoryItems).toEqual([]);
    expect(r.promptBlock).toBe("");
    expect(r.collector).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("mem"), expect.anything());
    warn.mockRestore();
  });

  it("passes no user for guests (public-only search)", async () => {
    await recallMemories({ agent: { id: "a", memory: "mem" } as any, contexts: [context], query: "q", user: undefined, db: dbFor() });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ user: undefined, role: undefined, limit: 10 }));
  });

  it("builds the search text from the previous user turns when the question is a short follow-up", async () => {
    await recallMemories({ agent: { id: "a", memory: "mem" } as any, contexts: [context], query: "sorry, ich meinte 000048F2", user, db: dbFor(), previousUserTurns: ["Welche Steuerung ist in Anlage 000048F1 verbaut?"] });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: "Welche Steuerung ist in Anlage 000048F1 verbaut?\nsorry, ich meinte 000048F2" }));
  });
});

describe("recallMemories followUp", () => {
  const chunkOf = (id: string) => ({ item_id: id, item_name: "T" + id, chunk_content: "c" + id }) as any;
  const rowOf = (id: string) => ({ id, name: "T" + id, information: "Fact " + id, type: "FACT", rights_mode: "public", created_by: null, createdAt: "2026-09-01", updatedAt: "2026-09-01" });
  // The collector's loader returns only the rows it is asked for and may see.
  const dbWith = (visible: string[]) => {
    let asked: string[] = [];
    const chain: any = {
      whereIn: jest.fn((_c: string, ids: string[]) => { asked = ids; return chain; }), whereNot: jest.fn(() => chain), where: jest.fn(() => chain),
      select: jest.fn(async () => asked.filter((id) => visible.includes(id)).map(rowOf)),
    };
    return jest.fn(() => chain);
  };
  const agent = { id: "a", memory: "mem", memory_config: { retrieval: { limit: 3 } } } as any;

  it("is absent when recall is off or there is no memory", async () => {
    const off = await recallMemories({ agent: { ...agent, memory_config: { retrieval: { enabled: false } } }, contexts: [context], query: "q", user, db: dbFor() });
    expect(off.followUp).toBeUndefined();
    expect((await recallMemories({ agent: { id: "a" } as any, contexts: [context], query: "q", user, db: dbFor() })).followUp).toBeUndefined();
  });

  it("searches with the same user, role and limit and returns only memories not recalled before", async () => {
    const s = jest.fn()
      .mockResolvedValueOnce({ chunks: [chunkOf("m1")] })
      .mockResolvedValueOnce({ chunks: [chunkOf("m1"), chunkOf("m2")] });
    const r = await recallMemories({ agent, contexts: [{ ...context, search: s }], query: "first question", user, db: dbWith(["m1", "m2"]) });
    const added = await r.followUp!("product family 57");
    expect(s).toHaveBeenLastCalledWith(expect.objectContaining({ query: "product family 57", user, role: "r1", limit: 3, method: "hybridSearch" }));
    expect(added.map((m) => m.id)).toEqual(["m2"]);
    expect(added[0].source).toBe("follow_up");
    expect(r.collector!.list().map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("appends to the SAME memoryItems array the knowledge search was given", async () => {
    const s = jest.fn()
      .mockResolvedValueOnce({ chunks: [chunkOf("m1")] })
      .mockResolvedValueOnce({ chunks: [chunkOf("m2")] });
    const r = await recallMemories({ agent, contexts: [{ ...context, search: s }], query: "first question", user, db: dbWith(["m1", "m2"]) });
    const handedToSearchTool = r.memoryItems;
    await r.followUp!("product family 57");
    expect(r.memoryItems).toBe(handedToSearchTool);
    expect(handedToSearchTool!.map((c) => c.item_id)).toEqual(["m1", "m2"]);
  });

  it("works when the first search found nothing", async () => {
    const s = jest.fn().mockResolvedValueOnce({ chunks: [] }).mockResolvedValueOnce({ chunks: [chunkOf("m2")] });
    const r = await recallMemories({ agent, contexts: [{ ...context, search: s }], query: "first question", user, db: dbWith(["m2"]) });
    expect(r.memoryItems).toEqual([]);
    expect((await r.followUp!("product family 57")).map((m) => m.id)).toEqual(["m2"]);
    expect(r.memoryItems!.map((c) => c.item_id)).toEqual(["m2"]);
  });

  it("does not pass on a chunk whose memory the caller may not see", async () => {
    const s = jest.fn().mockResolvedValueOnce({ chunks: [] }).mockResolvedValueOnce({ chunks: [chunkOf("hidden"), chunkOf("m2")] });
    const r = await recallMemories({ agent, contexts: [{ ...context, search: s }], query: "first question", user, db: dbWith(["m2"]) });
    expect((await r.followUp!("x y")).map((m) => m.id)).toEqual(["m2"]);
    expect(r.memoryItems!.map((c) => c.item_id)).toEqual(["m2"]);
  });

  it("returns nothing, without throwing, for an empty query or a failing search", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const s = jest.fn().mockResolvedValueOnce({ chunks: [] }).mockRejectedValueOnce(new Error("down"));
    const r = await recallMemories({ agent, contexts: [{ ...context, search: s }], query: "first question", user, db: dbWith([]) });
    expect(await r.followUp!("   ")).toEqual([]);
    expect(s).toHaveBeenCalledTimes(1);
    expect(await r.followUp!("product family 57")).toEqual([]);
    warn.mockRestore();
  });

  it("adds at most FOLLOW_UP_MAX_NEW memories per follow-up, the best-ranked ones", async () => {
    const many = Array.from({ length: 9 }, (_, i) => chunkOf("n" + i));
    const s = jest.fn().mockResolvedValueOnce({ chunks: [chunkOf("m1")] }).mockResolvedValueOnce({ chunks: [chunkOf("m1"), ...many] });
    const r = await recallMemories({ agent, contexts: [{ ...context, search: s }], query: "first question", user, db: dbWith(["m1", ...many.map((c: any) => c.item_id)]) });
    const added = await r.followUp!("product family 57");
    expect(added.map((m) => m.id)).toEqual(["n0", "n1", "n2", "n3", "n4"]);
    expect(r.memoryItems!.map((c) => c.item_id)).toEqual(["m1", "n0", "n1", "n2", "n3", "n4"]);
  });
});
