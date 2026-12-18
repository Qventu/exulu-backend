import { fromGraphqlErrors, isAccessRefusal } from "./op-output";

describe("isAccessRefusal", () => {
  it.each([
    // The routine resolvers in src/graphql/schemas/index.ts.
    "You don't have access to this workflow template.",
    "You don't have permission to manage routine triggers. Required: super_admin or workflows write access.",
    // An existing pattern (the generated mutations).
    "Insufficient permissions to edit this record",
  ])("matches %p", (message) => {
    expect(isAccessRefusal(message)).toBe(true);
  });

  it("does not match an ordinary failure", () => {
    expect(isAccessRefusal("Invalid cron schedule: 0 8 * *")).toBe(false);
  });
});

describe("fromGraphqlErrors", () => {
  it("maps the routine resolvers' refusal to sidekick_no_access with its message", () => {
    expect(fromGraphqlErrors([{ message: "You don't have access to this workflow template." }])).toEqual({
      type: "sidekick_no_access",
      result: "You don't have access to this workflow template.",
    });
  });

  it("maps anything else to sidekick_error", () => {
    expect(fromGraphqlErrors([{ message: "Email triggers require the queues entitlement." }])).toEqual({
      type: "sidekick_error",
      result: "Email triggers require the queues entitlement.",
    });
  });
});
