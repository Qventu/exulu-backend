import { parseDecimal } from "./decimal";

describe("parseDecimal", () => {
  it.each([
    ["89.90", "89.9"], ["-1234.5600", "-1234.56"], ["0", "0"], ["007.10", "7.1"],
    [89.9, "89.9"], [0.1, "0.1"], [-4500, "-4500"], ["1234567890123456.1234", "1234567890123456.1234"],
    ["-0", "0"], [" 12.5 ", "12.5"],
    [123456789.99, "123456789.99"], [1234567.89, "1234567.89"], [99999999.99, "99999999.99"],
    [1234567890123456, "1234567890123456"], [-0, "0"],
  ])("accepts %p as %p", (input, expected) => {
    expect(parseDecimal(input)).toEqual({ ok: true, value: expected });
  });

  it.each([
    ["1.23456", "too_many_decimals"], [0.00001, "too_many_decimals"],
    ["12345678901234567", "too_large"], [1e21, "too_large"],
    ["1,5", "not_a_number"], ["1e3", "not_a_number"], ["+5", "not_a_number"], ["", "not_a_number"],
    ["abc", "not_a_number"], [NaN, "not_a_number"], [Infinity, "not_a_number"],
    [0.1 + 0.2, "too_many_decimals"], [1e-7, "too_many_decimals"], [1e-11, "too_many_decimals"],
    [-1e21, "too_large"], ["-12345678901234567", "too_large"], ["-", "not_a_number"], [".5", "not_a_number"],
    ["1.", "not_a_number"], ["   ", "not_a_number"],
    [null, "not_a_number"], [undefined, "not_a_number"], [true, "not_a_number"], [{}, "not_a_number"],
  ])("rejects %p as %p", (input, reason) => {
    expect(parseDecimal(input)).toEqual({ ok: false, reason });
  });
});
