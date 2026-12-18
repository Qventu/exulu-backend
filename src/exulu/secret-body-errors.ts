import type { NextFunction, Request, Response } from "express";

/** The routes that receive a secret in their JSON body. */
export const SECRET_BODY_PATHS = ["/credentials/submit", "/sidekick/secret"];

/**
 * Error middleware for the global body parsers. A body that is not valid JSON
 * makes the parser throw a SyntaxError whose message can quote part of the
 * body (a piece of a key), and Express's default handler prints it and, outside
 * production, returns the stack. On the secret routes that failure answers a
 * fixed 400 and nothing from the error or the body is logged; every other error
 * goes on unchanged.
 */
export const handleSecretBodyParseError = (
  err: unknown,
  req: Pick<Request, "path">,
  res: Pick<Response, "status" | "json">,
  next: NextFunction,
): void => {
  const type = (err as { type?: unknown } | null)?.type;
  if (type === "entity.parse.failed" && SECRET_BODY_PATHS.includes(req.path)) {
    res.status(400).json({ ok: false, error: "invalid" });
    return;
  }
  next(err);
};
