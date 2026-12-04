import { Kind } from "graphql";

import { GraphQLDecimal } from "./index";

describe("GraphQLDecimal", () => {
  it("serialises to the canonical string", () => {
    expect(GraphQLDecimal.serialize("89.9000")).toBe("89.9");
    expect(GraphQLDecimal.serialize(null)).toBeNull();
  });

  it("accepts strings and numbers as input", () => {
    expect(GraphQLDecimal.parseValue("1234.56")).toBe("1234.56");
    expect(GraphQLDecimal.parseValue(89.9)).toBe("89.9");
  });

  it("rejects values with too many decimals, naming the reason", () => {
    expect(() => GraphQLDecimal.parseValue("1.23456")).toThrow(/too_many_decimals/);
  });

  it("parses float and int literals", () => {
    expect(GraphQLDecimal.parseLiteral({ kind: Kind.FLOAT, value: "0.1" } as any, {})).toBe("0.1");
    expect(GraphQLDecimal.parseLiteral({ kind: Kind.INT, value: "5" } as any, {})).toBe("5");
  });
});
