export const DECIMAL_PRECISION = 20;
export const DECIMAL_SCALE = 4;

const MAX_INTEGER_DIGITS = DECIMAL_PRECISION - DECIMAL_SCALE;

/** Canonical form: optional "-", digits, optionally "." and 1-4 digits. No exponent, separators or "+". */
export const DECIMAL_PATTERN = new RegExp(`^-?(0|[1-9]\\d{0,${MAX_INTEGER_DIGITS - 1}})(\\.\\d{1,${DECIMAL_SCALE}})?$`);

export type DecimalFailureReason = "not_a_number" | "too_many_decimals" | "too_large";

export type ParseDecimalResult = { ok: true; value: string } | { ok: false; reason: DecimalFailureReason };

const fail = (reason: DecimalFailureReason): ParseDecimalResult => ({ ok: false, reason });

/**
 * Parses a string or number into the canonical decimal string. Never rounds: a value with more
 * than 16 integer digits or 4 decimals is rejected.
 */
export const parseDecimal = (input: unknown): ParseDecimalResult => {
  let text: string;
  if (typeof input === "number") {
    if (!Number.isFinite(input)) return fail("not_a_number");
    // String() is the shortest round-trip form; it uses exponent notation for |n| >= 1e21 and
    // for non-zero |n| < 1e-6, which we reject rather than expand.
    text = String(input);
    const exponent = /e([+-])/i.exec(text);
    if (exponent) return fail(exponent[1] === "+" ? "too_large" : "too_many_decimals");
  } else if (typeof input === "string") {
    text = input.trim();
  } else {
    return fail("not_a_number");
  }

  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return fail("not_a_number");

  const integer = (match[2] ?? "").replace(/^0+(?=\d)/, "");
  const fraction = (match[3] ?? "").replace(/0+$/, "");

  if (integer.length > MAX_INTEGER_DIGITS) return fail("too_large");
  if (fraction.length > DECIMAL_SCALE) return fail("too_many_decimals");

  const isZero = integer === "0" && fraction === "";
  const sign = match[1] && !isZero ? "-" : "";
  return { ok: true, value: `${sign}${integer}${fraction ? `.${fraction}` : ""}` };
};
