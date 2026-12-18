import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { findCustomerName } from "./customer-names";

describe("findCustomerName", () => {
  it("lets the ordinary word open pass", () => expect(findCustomerName("please open the editor")).toBeNull());
  it("finds the company name OPEN", () => expect(findCustomerName("OPEN Digital")).toBe("OPEN"));
  it("finds a name in any case", () => expect(findCustomerName("the Newlift agent")).toBe("Newlift"));
  it("finds ai.open", () => expect(findCustomerName("ai.open")).toBe("ai.open"));
  it("returns null for clean text", () => expect(findCustomerName("A product catalogue agent.")).toBeNull());
});

describe("ee/sidekick source", () => {
  // The name list lives under src/__tests__, which the npm package does not
  // ship (package.json "files" publishes ee/ but not src/).
  const root = join(__dirname, "..", "..", "..", "ee", "sidekick");
  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [path] : [];
    });

  it("has source files to check", () => {
    expect(sourceFiles(root).length).toBeGreaterThan(5);
  });

  it("contains no customer name in any non-test file", () => {
    const hits = sourceFiles(root)
      .map((path) => ({ file: relative(root, path), name: findCustomerName(readFileSync(path, "utf8")) }))
      .filter((hit) => hit.name !== null);
    expect(hits).toEqual([]);
  });
});
