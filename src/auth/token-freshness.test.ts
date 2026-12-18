import { checkTokenFreshness, personalTokenMaxAgeDays } from "./token-freshness";

const now = new Date("2026-12-18T12:00:00Z");
const sec = (d: string) => Math.floor(new Date(d).getTime() / 1000);

describe("token freshness", () => {
  it("accepts a fresh token with no cutoff", () => {
    expect(checkTokenFreshness({ iat: sec("2026-12-18T11:00:00Z") }, {}, now, 90)).toEqual({ ok: true });
    expect(checkTokenFreshness({ iat: sec("2026-12-18T11:00:00Z") }, { tokens_valid_after: null }, now, 90)).toEqual({ ok: true });
  });
  it("refuses a token issued before the cutoff, accepts one issued in the same second or later", () => {
    const cutoff = new Date("2026-12-18T11:30:00.700Z");
    expect(checkTokenFreshness({ iat: sec("2026-12-18T11:29:59Z") }, { tokens_valid_after: cutoff }, now, 90))
      .toEqual({ ok: false, reason: "invalidated" });
    expect(checkTokenFreshness({ iat: sec("2026-12-18T11:30:00Z") }, { tokens_valid_after: cutoff }, now, 90)).toEqual({ ok: true });
    expect(checkTokenFreshness({ iat: sec("2026-12-18T11:30:01Z") }, { tokens_valid_after: cutoff }, now, 90)).toEqual({ ok: true });
  });
  it("reads the cutoff as a Date or as the string the driver may return", () => {
    expect(checkTokenFreshness({ iat: sec("2026-12-18T10:00:00Z") }, { tokens_valid_after: "2026-12-18T11:00:00.000Z" }, now, 90))
      .toEqual({ ok: false, reason: "invalidated" });
  });
  it("refuses a token older than the maximum age, whatever its exp", () => {
    expect(checkTokenFreshness({ iat: sec("2026-09-19T11:59:59Z") }, {}, now, 90)).toEqual({ ok: false, reason: "expired" });
    expect(checkTokenFreshness({ iat: sec("2026-09-19T12:00:01Z") }, {}, now, 90)).toEqual({ ok: true });
  });
  it("fails closed on an unparsable cutoff", () => {
    expect(checkTokenFreshness({ iat: sec("2026-12-18T11:00:00Z") }, { tokens_valid_after: "not a date" }, now, 90))
      .toEqual({ ok: false, reason: "invalidated" });
  });
  it("accepts a token issued exactly at the maximum age", () => {
    const iat = Math.floor(now.getTime() / 1000) - 90 * 86400;
    expect(checkTokenFreshness({ iat }, {}, now, 90)).toEqual({ ok: true });
  });
  it.each([undefined, null, "1766059200", NaN])("refuses iat = %p", (iat) => {
    expect(checkTokenFreshness({ iat }, {}, now, 90)).toEqual({ ok: false, reason: "no-iat" });
  });
  it.each([[undefined, 90], ["", 90], ["abc", 90], ["0", 90], ["-5", 90], ["0.5", 90], ["1e21", 90], ["1e-7", 90], ["Infinity", 90], ["99999", 90], ["3651", 90], ["30", 30], ["365", 365], ["30.9", 30], ["3650", 3650]])(
    "personalTokenMaxAgeDays(%p) = %p", (raw, expected) => {
      expect(personalTokenMaxAgeDays({ PERSONAL_TOKEN_MAX_AGE_DAYS: raw as any })).toBe(expected);
    });
  it("auth.ts checks freshness in the authtoken branch only", () => {
    const src = require("node:fs").readFileSync(require.resolve("./auth.ts"), "utf8");
    const tokenBranch = src.slice(src.indexOf("if (authtoken)"), src.indexOf("if (apikey)"));
    expect(tokenBranch).toMatch(/checkTokenFreshness\(/);
    expect(src.slice(src.indexOf("if (apikey)"))).not.toMatch(/checkTokenFreshness\(/);
  });
});
