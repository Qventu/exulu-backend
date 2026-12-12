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
 * Stubbed: the database (an in-memory agent_sessions / agent_messages), and the collaborators
 * that would reach S3, the memory store or other tables (session file listing, memory recall,
 * session project, routine handle, current-task title). The tool converter is replaced by one
 * plain AI SDK tool, so this does not exercise the real converter's toModelOutput slimming.
 */
type Row = { id: number; session: string; user: number; content: string; message_id: string; createdAt: Date };
const rows: Row[] = [];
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
  loadSessionFileListing: async () => "Files in this session:\n- offer-v2.pdf (12 KB)",
}));
jest.mock("./memory/recall", () => ({
  recallMemories: async () => ({
    collector: undefined,
    memoryItems: undefined,
    promptBlock: "Memories:\n- The FST-2 part ships from Bremen.",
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
const scriptedModel = (replies: unknown[][]) => {
  let call = 0;
  return new MockLanguageModelV3({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: replies[call++] as never }) }),
  });
};

const userMessage = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });

/** One chat turn as the route runs it: generateStream, the UI message stream, saveChat in onFinish. */
const runTurn = async (session: string, message: UIMessage, model: MockLanguageModelV3) => {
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
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("two plain turns: same system prompt, turn 1's request (with its block) is a prefix of turn 2's", async () => {
    const model = scriptedModel([textReply("Yes, three in stock."), textReply("It ships from Bremen.")]);

    await runTurn("s-plain", userMessage("u1", "Is the FST-2 in stock?"), model);
    await runTurn("s-plain", userMessage("u2", "Where does it ship from?"), model);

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
    expectPrefix(turn1, turn2);

    // Turn 2 adds turn 1's answer and its own user message with a block of its own.
    expect(turn2.slice(turn1.length).map((m) => JSON.parse(m).role)).toEqual(["assistant", "user"]);
    expect(turn2[turn2.length - 1]).toContain("<turn-context>");
    expect(turn2[turn2.length - 1]).toContain("Where does it ship from?");
  });

  it("turn 1 calls a tool: its last request, with the call and the result, is a prefix of turn 2's", async () => {
    const model = scriptedModel([toolCallReply, textReply("Three in stock in Bremen."), textReply("Yes.")]);

    await runTurn("s-tool", userMessage("u1", "Is the FST-2 in stock?"), model);
    await runTurn("s-tool", userMessage("u2", "Can I order two?"), model);

    expect(model.doStreamCalls).toHaveLength(3);
    const turn1First = serialized(model, 0);
    const turn1Last = serialized(model, 1);
    const turn2 = serialized(model, 2);

    // (a)
    expect(turn2[0]).toBe(turn1First[0]);
    expect(turn1Last[0]).toBe(turn1First[0]);

    // (b) for the tool turn: the first request ends on the user message with its block.
    expect(turn1First[turn1First.length - 1]).toContain("<turn-context>");
    expectPrefix(turn1First, turn2);

    // (c) the second step of turn 1 carries the tool call and its result, and turn 2 replays both unchanged.
    const toolSteps = model.doStreamCalls[1]!.prompt.slice(turn1First.length);
    expect(toolSteps.map((m) => m.role)).toEqual(["assistant", "tool"]);
    expect(turn1Last.join("")).toContain('"warehouse":"Bremen"');
    expectPrefix(turn1Last, turn2);
  });
});
