import { buildSchema } from "graphql";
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
    expect(assertQueryOnly("{ workflow_triggersPagination { items { s: secret } } }").ok).toBe(false);
  });
  it.each([
    ["inline fragment", "{ ... on Query { variablesPagination { items { value } } } }"],
    ["named fragment and spread", "query { ...F } fragment F on Query { x }"],
    ["aliased value", "{ variablesPagination { items { v: value encrypted } } }"],
    ["@skip on encrypted", "{ variablesPagination { items { value encrypted @skip(if: true) } } }"],
    ["@include on a field", "query($x: Boolean!) { a @include(if: $x) }"],
    ["singular root field", "{ variableOne { value } }"],
  ])("rejects %s", (_n, q) => expect(assertQueryOnly(q).ok).toBe(false));

  describe("with a schema", () => {
    const schema = buildSchema(`
      type Thing { id: ID value: String encrypted: Boolean }
      type Other { id: ID value: String }
      type Query { thingOne: Thing otherOne: Other }
    `);
    it("rejects value without encrypted under a non-variables root", () => {
      expect(assertQueryOnly("{ thingOne { value } }", schema).ok).toBe(false);
    });
    it("accepts value with encrypted", () => {
      expect(assertQueryOnly("{ thingOne { value encrypted } }", schema).ok).toBe(true);
    });
    it("accepts value on a type without an encrypted field", () => {
      expect(assertQueryOnly("{ otherOne { value } }", schema).ok).toBe(true);
    });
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
    const keys = ["guest_password_hash", "password_hash", "password", "anthropic_token", "secret", "signing_secret", "apikey", "temporary_token", "verify_token", "secrets", "webhook_url", "signing_secret_once"];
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
  it("withholds a routine trigger's webhook URL and one-time signing secret", async () => {
    // WorkflowTrigger.webhook_url is `${BACKEND}/webhooks/routine/${secret}`.
    const trigger = {
      id: "t1",
      type: "webhook",
      webhook_url: "https://imp.example.com/webhooks/routine/abc123secret",
      has_webhook: true,
      has_signing_secret: true,
      signing_secret_once: "whsec_fresh",
    };
    const run = jest.fn().mockResolvedValue({ data: { workflowTriggers: [trigger] } });
    const out = await exec(createSidekickReadTool({ run }), {
      query: "{ workflowTriggers(workflow: \"w1\") { id type webhook_url has_webhook has_signing_secret signing_secret_once } }",
    });
    expect(out).toMatchObject({
      type: "sidekick_read",
      data: { workflowTriggers: [{ id: "t1", type: "webhook", has_webhook: true, has_signing_secret: true }] },
    });
    if (out.type !== "sidekick_read") return;
    expect(out.result).not.toContain("abc123secret");
    expect(out.result).not.toContain("whsec_fresh");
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
  it("rejects a fragment before running", async () => {
    const run = jest.fn();
    const out = await exec(createSidekickReadTool({ run }), { query: "{ ... on Query { x } }" });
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
