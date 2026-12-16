/**
 * The stored turn context (memory recall, session-file listing) is model input. It must reach the
 * model on every later turn, and it must not reach the browser:
 * - getAgentMessages, which generateStream replays history from, returns the stored row as is;
 * - the UI message stream the chat route sends for the current turn carries none of the
 *   `originalMessages` metadata (the SDK reads only ids and roles off them for the stream), while
 *   onFinish, which the route persists from, still gets the block.
 */
const storedRows: Array<Record<string, unknown>> = [];

jest.mock("@SRC/postgres/client.ts", () => ({
  postgresClient: async () => ({
    db: {
      from: () => ({
        where: () => ({ orderBy: async () => storedRows }),
      }),
    },
  }),
}));

import { streamText, type UIMessage, type UIMessageChunk } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { getAgentMessages } from "./generate-stream";
import { attachTurnContext, buildTurnContext, withTurnContext } from "./turn-context";

const MEMORY = "Recalled memory: the guest must not see this";
const LISTING = "Session files: offer-v2.pdf";

const block = () =>
  buildTurnContext({ now: new Date("2026-12-12T09:41:00Z"), memoryContext: MEMORY, fileListing: LISTING });

const mockModel = () =>
  new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t0" },
          { type: "text-delta", id: "t0", delta: "In stock." },
          { type: "text-end", id: "t0" },
          { type: "finish", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ],
      }),
    }),
  });

const drain = async (originalMessages: UIMessage[]) => {
  const chunks: UIMessageChunk[] = [];
  let finished: UIMessage[] | undefined;
  const reader = streamText({ model: mockModel(), prompt: "q" })
    .toUIMessageStream({
      originalMessages,
      // The route's messageMetadata adds turn statistics on finish; it never reads the user message.
      messageMetadata: ({ part }) => (part.type === "finish" ? { totalTokens: 2 } : undefined),
      onFinish: ({ messages }) => {
        finished = messages;
      },
    })
    .getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
  }
  return { sent: JSON.stringify(chunks), finished: finished! };
};

describe("turn context exposure", () => {
  beforeEach(() => {
    storedRows.length = 0;
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("getAgentMessages, as generateStream replays it, still returns the stored block", async () => {
    const stored: UIMessage = {
      id: "u1",
      role: "user",
      metadata: { turnContext: block() },
      parts: [{ type: "text", text: "is the part in stock?" }],
    };
    const content = JSON.stringify(stored);
    storedRows.push({ id: 1, session: "s1", content, createdAt: "2026-12-12T09:41:00Z" });

    const rows = await getAgentMessages({ session: "s1", user: 7 });

    expect(rows[0].content).toBe(content);
    // generateStream: JSON.parse each row's content, then withTurnContext for the model.
    const replayed = withTurnContext(rows.map((row: { content: string }) => JSON.parse(row.content)));
    expect(replayed[0].parts[0]).toEqual({ type: "text", text: block() });
    expect((replayed[0].parts[0] as { text: string }).text).toContain(MEMORY);
  });

  it("the streamed response of a new turn carries no turn context; onFinish still has it", async () => {
    const originalMessages = attachTurnContext(
      [{ id: "u1", role: "user", parts: [{ type: "text", text: "is the part in stock?" }] }],
      block(),
    );

    const { sent, finished } = await drain(originalMessages);

    expect(sent).toContain("In stock.");
    expect(sent).not.toContain("turn-context");
    expect(sent).not.toContain("turnContext");
    expect(sent).not.toContain(MEMORY);
    expect(sent).not.toContain(LISTING);
    expect((finished[0]!.metadata as { turnContext?: string }).turnContext).toBe(block());
  });

  it("an approval continuation (history ends on the assistant message) sends none of the earlier blocks", async () => {
    const history: UIMessage[] = [
      { id: "u1", role: "user", metadata: { turnContext: block() }, parts: [{ type: "text", text: "q" }] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "Let me check." }] },
    ];

    const { sent, finished } = await drain(history);

    expect(sent).not.toContain("turn-context");
    expect(sent).not.toContain(MEMORY);
    expect((finished[0]!.metadata as { turnContext?: string }).turnContext).toBe(block());
  });
});
