import { assertQueryOnly, createSidekickReadTool, MAX_READ_CHARS, redactSecrets, type SidekickReadOutput } from "./read-tool";

const user = { id: 1, email: "a@example.com" };
const exec = (tool: any, params: Record<string, unknown>) => tool.tool.execute({ user, ...params }, {}) as Promise<SidekickReadOutput>;

describe("assertQueryOnly", () => {
  it("rejects a mutation", () => expect(assertQueryOnly("mutation { x }").ok).toBe(false));
  it("rejects a subscription", () => expect(assertQueryOnly("subscription { x }").ok).toBe(false));
  it("rejects two operations", () => expect(assertQueryOnly("query A { x } query B { y }").ok).toBe(false));
  it("accepts a shorthand query", () => expect(assertQueryOnly("{ agentsPagination { items { id } } }")).toEqual({ ok: true }));
  it("rejects a non-GraphQL string without throwing", () => expect(assertQueryOnly("not graphql").ok).toBe(false));
  it("rejects an alias that would hide a secret field from redaction", () => {
    expect(assertQueryOnly("{ users { h: password } }").ok).toBe(false);
  });
  it("rejects value under variables* without encrypted", () => {
    expect(assertQueryOnly("{ variablesPagination { items { value } } }").ok).toBe(false);
  });
  it("accepts value under variables* when encrypted is selected beside it", () => {
    expect(assertQueryOnly("{ variablesPagination { items { value encrypted } } }").ok).toBe(true);
  });
});

describe("redactSecrets", () => {
  it("removes secret keys at any depth", () => {
    expect(redactSecrets({ a: [{ guest_password_hash: "h", name: "n" }] })).toEqual({ a: [{ name: "n" }] });
  });
  it("removes value when encrypted is true", () => {
    expect(redactSecrets({ v: { value: "s", encrypted: true } })).toEqual({ v: { encrypted: true } });
  });
  it("keeps value when not encrypted", () => {
    expect(redactSecrets({ v: { value: "s", encrypted: false } })).toEqual({ v: { value: "s", encrypted: false } });
  });
  it("removes every listed secret key", () => {
    const keys = ["guest_password_hash", "password_hash", "password", "anthropic_token", "secret", "signing_secret", "apikey", "temporary_token", "verify_token", "secrets"];
    expect(redactSecrets(Object.fromEntries(keys.map((k) => [k, "x"]).concat([["keep", "y"]])))).toEqual({ keep: "y" });
  });
});

describe("sidekick_read execute", () => {
  it("truncates large results", async () => {
    const run = jest.fn().mockResolvedValue({ data: { big: "x".repeat(100_000) } });
    const out = await exec(createSidekickReadTool({ run }), { query: "{ big }" });
    expect(out.type).toBe("sidekick_read");
    if (out.type !== "sidekick_read") return;
    expect(out.truncated).toBe(true);
    expect(out.result.length).toBeLessThanOrEqual(MAX_READ_CHARS);
  });
  it("returns small results whole and redacted", async () => {
    const run = jest.fn().mockResolvedValue({ data: { a: { password: "p", n: 1 } } });
    const out = await exec(createSidekickReadTool({ run }), { query: "{ a { n } }" });
    expect(out).toEqual({ type: "sidekick_read", data: { a: { n: 1 } }, truncated: false, result: '{"a":{"n":1}}' });
  });
  it("turns GraphQL errors into sidekick_error with the first message", async () => {
    const run = jest.fn().mockResolvedValue({ errors: [{ message: "boom" }, { message: "two" }] });
    const out = await exec(createSidekickReadTool({ run }), { query: "{ x }" });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("boom");
  });
  it("errors without a user id and does not run", async () => {
    const run = jest.fn();
    const out = (await (createSidekickReadTool({ run }) as any).tool.execute({ query: "{ x }" }, {})) as SidekickReadOutput;
    expect(out.type).toBe("sidekick_error");
    expect(run).not.toHaveBeenCalled();
  });
  it("rejects value under variables* before running", async () => {
    const run = jest.fn();
    const out = await exec(createSidekickReadTool({ run }), { query: "{ variablesPagination { items { value } } }" });
    expect(out.type).toBe("sidekick_error");
    expect(run).not.toHaveBeenCalled();
  });
  it("rejects a mutation before running", async () => {
    const run = jest.fn();
    const out = await exec(createSidekickReadTool({ run }), { query: "mutation { x }" });
    expect(out.type).toBe("sidekick_error");
    expect(run).not.toHaveBeenCalled();
  });
});
