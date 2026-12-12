import type { UIMessage } from "ai";
import { stripInternalMessageMetadata, withoutInternalMessageMetadata } from "./internal-message-metadata";

const BLOCK = "<turn-context>\n\nRecalled memory: the guest must not see this\n\n</turn-context>";

describe("stripInternalMessageMetadata", () => {
    it("removes metadata.turnContext and keeps every other metadata key", () => {
        const stored = JSON.stringify({
            id: "u1",
            role: "user",
            metadata: { createdAt: "2026-12-12T09:41:00Z", turnContext: BLOCK, files: ["a.pdf"] },
            parts: [{ type: "text", text: "is the part in stock?" }],
        });

        const out = stripInternalMessageMetadata(stored);

        expect(out).not.toContain("turnContext");
        expect(out).not.toContain("Recalled memory");
        expect(JSON.parse(out)).toEqual({
            id: "u1",
            role: "user",
            metadata: { createdAt: "2026-12-12T09:41:00Z", files: ["a.pdf"] },
            parts: [{ type: "text", text: "is the part in stock?" }],
        });
        // Key order is kept: metadata stays between role and parts.
        expect(Object.keys(JSON.parse(out))).toEqual(["id", "role", "metadata", "parts"]);
    });

    it("keeps an empty metadata object when turnContext was its only key", () => {
        const stored = JSON.stringify({ id: "u1", role: "user", metadata: { turnContext: BLOCK }, parts: [] });
        expect(stripInternalMessageMetadata(stored)).toBe(JSON.stringify({ id: "u1", role: "user", metadata: {}, parts: [] }));
    });

    it("returns the same string instance for a message without the key", () => {
        const withMetadata = JSON.stringify({ id: "a1", role: "assistant", metadata: { totalTokens: 3 }, parts: [] });
        const withoutMetadata = JSON.stringify({ id: "u0", role: "user", parts: [{ type: "text", text: "hi" }] });
        // A text that merely mentions the key is not metadata.
        const mention = JSON.stringify({ id: "u2", role: "user", parts: [{ type: "text", text: '"turnContext"' }] });

        expect(stripInternalMessageMetadata(withMetadata)).toBe(withMetadata);
        expect(stripInternalMessageMetadata(withoutMetadata)).toBe(withoutMetadata);
        expect(stripInternalMessageMetadata(mention)).toBe(mention);
    });

    it("returns unparsable or non-object content unchanged", () => {
        for (const content of ["", "not json", '{"id":"u1","metadata":{"turnContext":"x"', "null", "[1,2]", '"text"']) {
            expect(stripInternalMessageMetadata(content)).toBe(content);
        }
    });
});

describe("withoutInternalMessageMetadata", () => {
    it("drops turnContext from parsed messages without mutating them", () => {
        const user: UIMessage = {
            id: "u1",
            role: "user",
            metadata: { turnContext: BLOCK, createdAt: "x" },
            parts: [{ type: "text", text: "q" }],
        };
        const assistant: UIMessage = { id: "a1", role: "assistant", parts: [{ type: "text", text: "a" }] };

        const out = withoutInternalMessageMetadata([user, assistant]);

        expect(out[0]).toEqual({ id: "u1", role: "user", metadata: { createdAt: "x" }, parts: [{ type: "text", text: "q" }] });
        expect(out[1]).toBe(assistant);
        expect((user.metadata as Record<string, unknown>).turnContext).toBe(BLOCK);
    });
});
