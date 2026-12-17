import { APICallError, RetryError, TypeValidationError } from "ai";
import { describeRequestError } from "./request-error";
import { ContextCompactionRequiredError, deriveContextBudget } from "./context-budget";

describe("describeRequestError — HTTP status and body for errors thrown before streaming starts", () => {
  it("maps a stored-history validation failure to 422 with a short message instead of the multi-megabyte value dump", () => {
    const err = new TypeValidationError({
      value: [{ id: "a1", role: "assistant", parts: [] }],
      cause: new Error('[{"path":[10,"parts"],"message":"Message must contain at least one part"}]'),
    });
    const out = describeRequestError(err);
    expect(out.status).toBe(422);
    expect(out.body).toContain("Message must contain at least one part");
    expect(out.body.length).toBeLessThan(600);
  });

  it("keeps the 413 contract for context compaction", () => {
    const err = new ContextCompactionRequiredError(300000, deriveContextBudget(128000));
    const out = describeRequestError(err);
    expect(out.status).toBe(413);
    expect(out.body).toBe(err.message);
  });

  const providerError = (statusCode: number, message: string) =>
    new APICallError({ message, url: "http://litellm/v1/chat/completions", requestBodyValues: {}, statusCode });

  it("maps a provider rate limit to 429, also when the SDK gave up after retries", () => {
    const azure =
      "litellm.RateLimitError: AzureException RateLimitError - Your requests to gpt-4o for gpt-4o in westeurope have exceeded token rate limit.";
    const direct = describeRequestError(providerError(429, azure));
    expect(direct.status).toBe(429);
    expect(direct.body).toContain("rate limit");
    expect(direct.body).toContain("exceeded token rate limit");

    const last = providerError(429, azure);
    const retried = new RetryError({
      message: `Failed after 3 attempts. Last error: ${azure}`,
      reason: "maxRetriesExceeded",
      errors: [last, last, last],
    });
    expect(describeRequestError(retried).status).toBe(429);
    expect(describeRequestError(retried).body.length).toBeLessThan(700);
  });

  it("keeps other provider errors at 500", () => {
    expect(describeRequestError(providerError(400, "bad schema")).status).toBe(500);
  });

  it("maps anything else to 500 with the error message", () => {
    expect(describeRequestError(new Error("boom"))).toEqual({ status: 500, body: "boom" });
    expect(describeRequestError("weird")).toEqual({ status: 500, body: "weird" });
  });
});
