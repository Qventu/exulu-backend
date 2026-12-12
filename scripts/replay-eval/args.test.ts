import { flagValue, flagValues } from "./args";

const argv = (...args: string[]) => ["node", "script.ts", ...args];

describe("flagValue", () => {
    test("reads --name value and --name=value", () => {
        expect(flagValue(argv("--set", "retrieval", "--limit=20"), "set")).toBe("retrieval");
        expect(flagValue(argv("--set", "retrieval", "--limit=20"), "limit")).toBe("20");
    });

    test("an absent flag is undefined", () => {
        expect(flagValue(argv("--set", "retrieval"), "limit")).toBeUndefined();
        // A flag whose name merely starts with the asked one is a different flag.
        expect(flagValue(argv("--limits", "3"), "limit")).toBeUndefined();
    });

    test("refuses a flag followed by another flag", () => {
        expect(() => flagValue(argv("--instance", "--yes"), "instance")).toThrow('--instance needs a value, got the flag "--yes"');
    });

    test("refuses a flag at the end with no value", () => {
        expect(() => flagValue(argv("--set", "retrieval", "--judge-model"), "judge-model")).toThrow("--judge-model needs a value");
    });

    test("refuses an empty inline value", () => {
        expect(() => flagValue(argv("--limit="), "limit")).toThrow("--limit needs a value");
    });
});

describe("flagValues", () => {
    test("collects every occurrence in both spellings, in order", () => {
        expect(flagValues(argv("--model-map", "a=b", "--x", "1", "--model-map=c=d"), "model-map")).toEqual(["a=b", "c=d"]);
    });

    test("absent is empty; a missing value is refused", () => {
        expect(flagValues(argv("--x", "1"), "model-map")).toEqual([]);
        expect(() => flagValues(argv("--model-map"), "model-map")).toThrow("--model-map needs a value");
        expect(() => flagValues(argv("--model-map", "--yes"), "model-map")).toThrow("needs a value");
    });
});
