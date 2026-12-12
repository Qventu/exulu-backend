/**
 * End to end through the real generateStream: two consecutive turns of one session, persisted
 * the way the chat route does it (UI message stream onFinish -> saveChat -> agent_messages
 * content), replayed by the second turn from the stored rows. What the mock model receives is
 * the request a provider would cache:
 * (a) the system prompt does not change between the turns;
 * (b) turn 1's request is a prefix of turn 2's, up to and including turn 1's user message with
 *     its turn context block;
 * (c) the same when turn 1 called a tool: turn 1's last request, which carries the tool call and
 *     its result, is a prefix of turn 2's.
 *
 * Everything volatile differs between the turns, so a regression that lets it into the prefix
 * shows: the clock moves across a minute and a date boundary (only Date is faked; timers and
 * promises stay real, so the SDK's stream handling is untouched), and the memory recall and the
 * session file listing return different content on turn 2.
 *
 * Stubbed: the database (an in-memory agent_sessions / agent_messages), and the collaborators
 * that would reach S3, the memory store or other tables (session file listing, memory recall,
 * session project, routine handle, current-task title). The tool converter is replaced by one
 * plain AI SDK tool, so this does not exercise the real converter's toModelOutput slimming.
 */
type Row = { id: number; session: string; user: number; content: string; message_id: string; createdAt: Date };
const rows: Row[] = [];
// Which turn of the test is running (1 or 2); the recall and listing stubs answer per turn.
let mockTurn = 1;
// Set by a test to make the in-turn memory follow-up find this memory (memory/recall-step.ts).
let mockFollowUpMemory: unknown;
let nextRowId = 1;

const agentMessagesTable = () => ({
  where: (where: { session: string; user?: number | null }) => ({
    orderBy: async () =>
      rows
        .filter((row) => row.session === where.session && (!("user" in where) || row.user === where.user))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id),
  }),
  insert: (row: Omit<Row, "id" | "createdAt">) => {
    const write = async () => {
      const existing = rows.find((r) => r.message_id === row.message_id);
      if (existing) Object.assign(existing, row);
      else rows.push({ ...row, id: nextRowId, createdAt: new Date(Date.UTC(2026, 11, 12, 9, 0, nextRowId++)) });
      return [{ id: 1 }];
    };
    const mutation = { returning: () => mutation, onConflict: () => ({ merge: () => mutation }), then: (ok: any, ko: any) => write().then(ok, ko) };
    return mutation;
  },
});

jest.mock("@SRC/postgres/client.ts", () => ({
  postgresClient: async () => ({
    db: {
      from: (table: string) =>
        table === "agent_sessions"
          ? { where: ({ id }: { id: string }) => ({ first: async () => ({ id, user: 7, metadata: {} }) }) }
          : agentMessagesTable(),
    },
  }),
}));

jest.mock("./resolve-session-project", () => ({ resolveSessionProject: async () => null }));
jest.mock("./task-description.ts", () => ({ setSessionCurrentTask: async () => undefined }));
jest.mock("./routines/routine-handle", () => ({ resolveRoutineHandleFactory: async () => undefined }));
jest.mock("./session-file-listing", () => ({
  ...jest.requireActual("./session-file-listing"),
  loadSessionFileListing: async () =>
    mockTurn === 1 ? "Files in this session:\n- offer-v2.pdf (12 KB)" : "Files in this session:\n- offer-v2.pdf (12 KB)\n- invoice-77.pdf (3 KB)",
}));
jest.mock("./memory/recall", () => ({
  recallMemories: async () => ({
    collector: undefined,
    memoryItems: undefined,
    promptBlock:
      mockTurn === 1
        ? "Memories:\n- The FST-2 part ships from Bremen."
        : "Memories:\n- The FST-2 part ships from Bremen.\n- The customer prefers invoices by mail.",
    followUp: mockFollowUpMemory ? async () => [mockFollowUpMemory] : undefined,
  }),
}));
jest.mock("@SRC/templates/tools/convert-exulu-tools-to-ai-sdk-tools.ts", () => {
  const { tool } = jest.requireActual("ai");
  const { z } = jest.requireActual("zod");
  return {
    convertExuluToolsToAiSdkTools: async () => ({
      stock_lookup: tool({
        description: "Looks up the stock of a part.",
        inputSchema: z.object({ sku: z.string() }),
        execute: async ({ sku }: { sku: string }) => ({ sku, inStock: 3, warehouse: "Bremen" }),
      }),
    }),
  };
});

import { createIdGenerator, type UIMessage } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { generateStream, saveChat } from "./generate-stream";

const USER = { id: 7, role: { id: "r1" } } as any;
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

const textReply = (text: string) => [
  { type: "stream-start", warnings: [] },
  { type: "text-start", id: "t0" },
  { type: "text-delta", id: "t0", delta: text },
  { type: "text-end", id: "t0" },
  { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
];

const toolCallReply = [
  { type: "stream-start", warnings: [] },
  { type: "tool-call", toolCallId: "call-1", toolName: "stock_lookup", input: JSON.stringify({ sku: "FST-2" }) },
  { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: USAGE },
];

/** A mock model that answers each request with the next scripted reply and records the request. */
const scriptedModel = (replies: unknown[][], modelId?: string) => {
  let call = 0;
  return new MockLanguageModelV3({
    modelId,
    doStream: async () => ({ stream: simulateReadableStream({ chunks: replies[call++] as never }) }),
  });
};

const userMessage = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });

/** One chat turn as the route runs it: generateStream, the UI message stream, saveChat in onFinish. */
const runTurn = async (turn: 1 | 2, session: string, message: UIMessage, model: MockLanguageModelV3) => {
  mockTurn = turn;
  // Turn 1 late on 12 Dec, turn 2 almost five minutes later on 13 Dec.
  jest.setSystemTime(turn === 1 ? new Date("2026-12-12T23:58:30Z") : new Date("2026-12-13T00:03:10Z"));
  const result = await generateStream({ user: USER, session, message, languageModel: model });
  let saved: Promise<void> | undefined;
  const reader = result.stream
    .toUIMessageStream({
      originalMessages: result.originalMessages,
      generateMessageId: createIdGenerator({ prefix: "msg_", size: 16 }),
      onFinish: ({ messages }) => {
        saved = saveChat({ session, user: USER.id, messages });
      },
    })
    .getReader();
  while (!(await reader.read()).done) {
    /* drain */
  }
  await saved;
  return result;
};

/** Each prompt message serialized on its own, so prefixes compare message by message. */
const serialized = (model: MockLanguageModelV3, call: number) =>
  model.doStreamCalls[call]!.prompt.map((message) => JSON.stringify(message));

const expectPrefix = (prefix: string[], whole: string[]) => {
  expect(whole.length).toBeGreaterThan(prefix.length);
  expect(whole.slice(0, prefix.length)).toEqual(prefix);
};

describe("turn N+1's model input extends turn N's byte for byte", () => {
  beforeEach(() => {
    rows.length = 0;
    nextRowId = 1;
    mockTurn = 1;
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout", "queueMicrotask", "performance", "hrtime", "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback"] });
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("two plain turns: same system prompt, turn 1's request (with its block) is a prefix of turn 2's", async () => {
    const model = scriptedModel([textReply("Yes, three in stock."), textReply("It ships from Bremen.")]);

    await runTurn(1, "s-plain", userMessage("u1", "Is the FST-2 in stock?"), model);
    await runTurn(2, "s-plain", userMessage("u2", "Where does it ship from?"), model);

    expect(model.doStreamCalls).toHaveLength(2);
    const turn1 = serialized(model, 0);
    const turn2 = serialized(model, 1);

    // (a) The system prompt is the first prompt message and identical.
    expect(model.doStreamCalls[0]!.prompt[0]!.role).toBe("system");
    expect(turn2[0]).toBe(turn1[0]);

    // (b) Turn 1's whole request ends on its user message, which carries the turn context block.
    const lastOfTurn1 = model.doStreamCalls[0]!.prompt[turn1.length - 1]!;
    expect(lastOfTurn1.role).toBe("user");
    expect(turn1[turn1.length - 1]).toContain("<turn-context>");
    expect(turn1[turn1.length - 1]).toContain("The FST-2 part ships from Bremen.");
    expect(turn1[turn1.length - 1]).toContain("offer-v2.pdf");
    expect(turn1[turn1.length - 1]).toContain("Is the FST-2 in stock?");
    expect(turn1[turn1.length - 1]).toContain("2026-12-12");
    expectPrefix(turn1, turn2);

    // Turn 2 adds turn 1's answer and its own user message with a block of its own.
    expect(turn2.slice(turn1.length).map((m) => JSON.parse(m).role)).toEqual(["assistant", "user"]);
    expect(turn2[turn2.length - 1]).toContain("<turn-context>");
    expect(turn2[turn2.length - 1]).toContain("Where does it ship from?");
    // Its block carries turn 2's own clock, memory and listing, none of which reached the prefix.
    expect(turn2[turn2.length - 1]).toContain("2026-12-13");
    expect(turn2[turn2.length - 1]).toContain("invoice-77.pdf");
    expect(turn2[turn2.length - 1]).toContain("invoices by mail");
    expect(turn2[0]).not.toContain("invoice-77.pdf");
  });

  it("turn 1 calls a tool: its last request, with the call and the result, is a prefix of turn 2's", async () => {
    const model = scriptedModel([toolCallReply, textReply("Three in stock in Bremen."), textReply("Yes.")]);

    await runTurn(1, "s-tool", userMessage("u1", "Is the FST-2 in stock?"), model);
    await runTurn(2, "s-tool", userMessage("u2", "Can I order two?"), model);

    expect(model.doStreamCalls).toHaveLength(3);
    const turn1First = serialized(model, 0);
    const turn1Last = serialized(model, 1);
    const turn2 = serialized(model, 2);

    // (a)
    expect(turn2[0]).toBe(turn1First[0]);
    expect(turn1Last[0]).toBe(turn1First[0]);

    // (b) for the tool turn: the first request ends on the user message with its block.
    expect(turn1First[turn1First.length - 1]).toContain("<turn-context>");
    expect(turn2[turn2.length - 1]).toContain("2026-12-13");
    expectPrefix(turn1First, turn2);

    // (c) the second step of turn 1 carries the tool call and its result, and turn 2 replays both unchanged.
    const toolSteps = model.doStreamCalls[1]!.prompt.slice(turn1First.length);
    expect(toolSteps.map((m) => m.role)).toEqual(["assistant", "tool"]);
    expect(turn1Last.join("")).toContain('"warehouse":"Bremen"');
    expectPrefix(turn1Last, turn2);
  });
});

const CACHE_CONTROL = { type: "ephemeral" };
type PromptMessage = { role: string; content: unknown; providerOptions?: any };

/** Where a cache marker sits on a prompt message: on the message, on a part, or nowhere. */
const markerOf = (message: PromptMessage) => {
  if (message.providerOptions?.openaiCompatible?.cache_control) return message.providerOptions.openaiCompatible.cache_control;
  if (!Array.isArray(message.content)) return undefined;
  return message.content.map((part: any) => part.providerOptions?.openaiCompatible?.cache_control).find(Boolean);
};

const markedIndices = (model: MockLanguageModelV3, call: number) =>
  model.doStreamCalls[call]!.prompt.flatMap((message, i) => (markerOf(message as PromptMessage) ? [i] : []));

/** A prompt message serialized without its cache marker. */
const withoutMarker = (message: unknown) =>
  JSON.stringify(message, (key, value) => {
    if (key !== "providerOptions" || !value) return value;
    const { cache_control: _marker, ...openaiCompatible } = value.openaiCompatible ?? {};
    const rest = { ...value, openaiCompatible };
    if (Object.keys(openaiCompatible).length === 0) delete rest.openaiCompatible;
    return Object.keys(rest).length === 0 ? undefined : rest;
  });

const serializedWithoutMarkers = (model: MockLanguageModelV3, call: number) => model.doStreamCalls[call]!.prompt.map(withoutMarker);

describe("Claude models: cache markers on the system prompt and the last message of each step", () => {
  beforeEach(() => {
    rows.length = 0;
    nextRowId = 1;
    mockTurn = 1;
    mockFollowUpMemory = undefined;
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout", "queueMicrotask", "performance", "hrtime", "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback"] });
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("two plain turns: system and last message marked; turn 1 is a prefix of turn 2 apart from the moved marker; nothing stored carries it", async () => {
    const model = scriptedModel([textReply("Yes, three in stock."), textReply("It ships from Bremen.")], "claude-sonnet-5");

    const first = await runTurn(1, "s-claude", userMessage("u1", "Is the FST-2 in stock?"), model);
    const second = await runTurn(2, "s-claude", userMessage("u2", "Where does it ship from?"), model);

    expect(model.doStreamCalls).toHaveLength(2);
    for (const call of [0, 1]) {
      const prompt = model.doStreamCalls[call]!.prompt;
      expect(prompt[0]!.role).toBe("system");
      expect(markerOf(prompt[0] as PromptMessage)).toEqual(CACHE_CONTROL);
      expect(prompt[prompt.length - 1]!.role).toBe("user");
      // Two breakpoints: the system prompt and the last message, nothing in between.
      expect(markedIndices(model, call)).toEqual([0, prompt.length - 1]);
    }

    // The marker moved from turn 1's user message to turn 2's; without it, the bytes extend.
    const turn1 = serializedWithoutMarkers(model, 0);
    const turn2 = serializedWithoutMarkers(model, 1);
    expect(turn2[0]).toBe(turn1[0]);
    expectPrefix(turn1, turn2);
    expect(serialized(model, 1)[turn1.length - 1]).not.toContain("cache_control");

    // Never persisted: not in the stored rows, not in the messages handed back to the route.
    expect(rows.length).toBeGreaterThanOrEqual(4);
    for (const row of rows) expect(row.content).not.toContain("cache_control");
    expect(JSON.stringify(first.originalMessages)).not.toContain("cache_control");
    expect(JSON.stringify(second.originalMessages)).not.toContain("cache_control");
  });

  it("tool turn with a memory follow-up: each step marks its final last message, the appended note included", async () => {
    mockFollowUpMemory = {
      id: "m-9", contextId: "memories", title: "Bremen stock", information: "Bremen restocks on Mondays.",
      rights_mode: "public", createdBy: null, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", source: "follow_up",
    };
    const model = scriptedModel([toolCallReply, textReply("Three in stock in Bremen."), textReply("Yes.")], "claude-sonnet-5");

    await runTurn(1, "s-claude-tool", userMessage("u1", "Is the FST-2 in stock?"), model);
    mockFollowUpMemory = undefined;
    await runTurn(2, "s-claude-tool", userMessage("u2", "Can I order two?"), model);

    expect(model.doStreamCalls).toHaveLength(3);
    const step2 = model.doStreamCalls[1]!.prompt;
    // Step 2 ends on the follow-up note memoryRecallStep appended after the tool result; the
    // marker is on the note, not on the tool message before it.
    expect(step2.slice(-3).map((m) => m.role)).toEqual(["assistant", "tool", "user"]);
    expect(JSON.stringify(step2[step2.length - 1])).toContain("Bremen restocks on Mondays.");
    for (const call of [0, 1, 2]) {
      const prompt = model.doStreamCalls[call]!.prompt;
      expect(markedIndices(model, call)).toEqual([0, prompt.length - 1]);
      expect(markerOf(prompt[prompt.length - 1] as PromptMessage)).toEqual(CACHE_CONTROL);
    }

    // Prefix apart from the markers: turn 1's first request, and its tool step without the
    // per-step note (which is not part of the stored history), extend into turn 2.
    const turn2 = serializedWithoutMarkers(model, 2);
    expectPrefix(serializedWithoutMarkers(model, 0), turn2);
    expectPrefix(serializedWithoutMarkers(model, 1).slice(0, -1), turn2);
    for (const row of rows) expect(row.content).not.toContain("cache_control");
  });
});
