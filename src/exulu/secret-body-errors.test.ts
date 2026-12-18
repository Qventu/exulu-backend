import { handleSecretBodyParseError } from "./secret-body-errors";

const parseError = (body: string) =>
  Object.assign(new SyntaxError(`Unexpected token in JSON at position 9: ${body}`), {
    type: "entity.parse.failed",
    body,
    stack: `SyntaxError: ${body}\n    at parse`,
  });

const fakeRes = () => {
  const res: any = { statusCode: 0, payload: undefined };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (p: unknown) => ((res.payload = p), res);
  return res;
};

describe("handleSecretBodyParseError", () => {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  afterAll(() => spies.forEach((s) => s.mockRestore()));

  it.each(["/sidekick/secret", "/credentials/submit"])("answers 400 invalid on %s and leaks nothing", (path) => {
    const body = '{"value":"sk-live-SECRET-KEY-123", ';
    const res = fakeRes();
    const next = jest.fn();
    handleSecretBodyParseError(parseError(body), { path }, res, next);
    expect(res.statusCode).toBe(400);
    expect(res.payload).toEqual({ ok: false, error: "invalid" });
    expect(next).not.toHaveBeenCalled();
    expect(JSON.stringify(res.payload)).not.toContain("SECRET-KEY");
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain("SECRET-KEY");
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("passes a parse failure on any other path on unchanged", () => {
    const err = parseError("{");
    const res = fakeRes();
    const next = jest.fn();
    handleSecretBodyParseError(err, { path: "/test" }, res, next);
    expect(next).toHaveBeenCalledWith(err);
    expect(res.statusCode).toBe(0);
  });

  it("passes every other error on the secret paths on unchanged", () => {
    const err = Object.assign(new Error("too large"), { type: "entity.too.large" });
    const res = fakeRes();
    const next = jest.fn();
    handleSecretBodyParseError(err, { path: "/sidekick/secret" }, res, next);
    expect(next).toHaveBeenCalledWith(err);
    expect(res.statusCode).toBe(0);
  });
});
