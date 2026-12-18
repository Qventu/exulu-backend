import { fingerprintTool } from "./fingerprint";

describe("fingerprintTool", () => {
  const base = { name: "search", description: "Find things", inputSchema: { type: "object", properties: { q: { type: "string" }, n: { type: "number" } } } };

  it("is stable under key order at every level", () => {
    const reordered = { inputSchema: { properties: { n: { type: "number" }, q: { type: "string" } }, type: "object" }, description: "Find things", name: "search" };
    expect(fingerprintTool(reordered)).toBe(fingerprintTool(base));
    expect(fingerprintTool(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes with the description", () => {
    expect(fingerprintTool({ ...base, description: "Find other things" })).not.toBe(fingerprintTool(base));
  });

  it("changes with the schema", () => {
    const other = { ...base, inputSchema: { type: "object", properties: { q: { type: "number" }, n: { type: "number" } } } };
    expect(fingerprintTool(other)).not.toBe(fingerprintTool(base));
  });

  it("changes with the name", () => {
    expect(fingerprintTool({ ...base, name: "lookup" })).not.toBe(fingerprintTool(base));
  });
});
