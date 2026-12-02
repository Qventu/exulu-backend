jest.mock("@EE/rbac-resolver.ts", () => ({
  RBACResolver: jest.fn(async () => ({ type: "teams", users: [], roles: [], teams: [{ id: "t1" }] })),
}));

import { resolveRbacField } from "./rbac-field";
import { RBACResolver } from "@EE/rbac-resolver.ts";

const table: any = { name: { singular: "sea_variations_items", plural: "sea_variations_items" } };
const parent = { id: "row1", rights_mode: "teams" };

describe("resolveRbacField", () => {
  beforeEach(() => (RBACResolver as jest.Mock).mockClear());

  it("returns null for a companion request, without loading the grants", async () => {
    const out = await resolveRbacField(table, parent, { db: {}, user: { id: 5, via_companion: true } });
    expect(out).toBeNull();
    expect(RBACResolver).not.toHaveBeenCalled();
  });

  it("returns the grant lists without the header (unchanged)", async () => {
    const db = {};
    const out = await resolveRbacField(table, parent, { db, user: { id: 5 } });
    expect(out).toEqual({ type: "teams", users: [], roles: [], teams: [{ id: "t1" }] });
    expect(RBACResolver).toHaveBeenCalledWith(db, "sea_variations_items", "row1", "teams");
  });
});
