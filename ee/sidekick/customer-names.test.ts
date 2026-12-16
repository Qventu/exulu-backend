import { findCustomerName } from "./customer-names";

describe("findCustomerName", () => {
  it("lets the ordinary word open pass", () => expect(findCustomerName("please open the editor")).toBeNull());
  it("finds the company name OPEN", () => expect(findCustomerName("OPEN Digital")).toBe("OPEN"));
  it("finds a name in any case", () => expect(findCustomerName("the Newlift agent")).toBe("Newlift"));
  it("finds ai.open", () => expect(findCustomerName("ai.open")).toBe("ai.open"));
  it("returns null for clean text", () => expect(findCustomerName("A product catalogue agent.")).toBeNull());
});
