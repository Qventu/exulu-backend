import { automaticWebSearch } from "./web-search-policy";
const id = "internet_search";
const make = (variable: string | boolean) => ({
  id,
  type: "web_search",
  config: [{ name: "automatic_web_search", type: "boolean" as const, variable }],
});
it("applies only the explicit switch on this agent's own web search", () => {
  expect(automaticWebSearch(id)).toBe(false);
  for (const off of ["false", false, "", "1"])
    expect(automaticWebSearch(id, make(off))).toBe(false);
  for (const on of ["true", true]) expect(automaticWebSearch(id, make(on))).toBe(true);
  expect(automaticWebSearch("remember", make(true))).toBe(false);
  expect(automaticWebSearch(id, { ...make(true), id: "other" })).toBe(false);
});
