/**
 * The turn context block must reach the stored user message: later turns replay it from the
 * row (withTurnContext), so a block that is only sent and never stored would change the model
 * input of every later turn. This follows the chat route's path: generateStream hands back
 * `originalMessages` (with the block attached), the UI message stream's onFinish receives them
 * plus the answer, and the route passes those to saveChat, which inserts each as JSON `content`.
 */
const inserted: Array<Record<string, unknown>> = [];

jest.mock("@SRC/postgres/client.ts", () => ({
  postgresClient: async () => ({
    db: {
      from: () => ({
        insert: (row: Record<string, unknown>) => {
          inserted.push(row);
          const mutation = Promise.resolve([{ id: inserted.length }]) as Promise<unknown> & Record<string, unknown>;
          mutation.returning = () => mutation;
          mutation.onConflict = () => ({ merge: () => mutation });
          return mutation;
        },
      }),
    },
  }),
}));

import { streamText, type UIMessage } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { saveChat } from "./generate-stream";
import { attachTurnContext, buildTurnContext } from "./turn-context";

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

describe("turn context persistence", () => {
  beforeEach(() => {
    inserted.length = 0;
  });

  it("saveChat stores the user message with its turn context block", async () => {
    const history: UIMessage[] = [
      { id: "u0", role: "user", parts: [{ type: "text", text: "first" }] },
      { id: "a0", role: "assistant", parts: [{ type: "text", text: "answer" }] },
      { id: "u1", role: "user", parts: [{ type: "text", text: "is the part in stock?" }] },
    ];
    const originalMessages = attachTurnContext(
      history,
      buildTurnContext({ now: new Date("2026-12-12T09:41:00Z"), answerLanguage: "Answer in English." }),
    );

    let finished: UIMessage[] | undefined;
    const result = streamText({ model: mockModel(), prompt: "is the part in stock?" });
    const reader = result
      .toUIMessageStream({
        originalMessages,
        onFinish: ({ messages }) => {
          finished = messages;
        },
      })
      .getReader();
    while (!(await reader.read()).done) {
      /* drain */
    }

    expect(finished?.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    await saveChat({ session: "s1", user: 7, messages: finished! });

    const storedUser = inserted
      .map((row) => JSON.parse(row.content as string) as UIMessage)
      .find((m) => m.id === "u1");
    const turnContext = (storedUser?.metadata as { turnContext?: unknown } | undefined)?.turnContext;
    expect(typeof turnContext).toBe("string");
    expect((turnContext as string).length).toBeGreaterThan(0);
    expect(turnContext).toContain("<turn-context>");
    expect(turnContext).toContain("Answer in English.");
    // The stored parts are what the user sent: the block lives in metadata only.
    expect(storedUser?.parts).toEqual([{ type: "text", text: "is the part in stock?" }]);

    const storedOlder = inserted.map((row) => JSON.parse(row.content as string) as UIMessage).find((m) => m.id === "u0");
    expect(storedOlder?.metadata).toBeUndefined();
  });
});
