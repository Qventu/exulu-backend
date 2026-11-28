import Knex from "knex";

import { mapType } from "./map-types";

const knex = Knex({ client: "pg" });

describe("mapType", () => {
  it("maps decimal to numeric(20,4)", () => {
    const sql = knex.schema.createTable("t", (t) => mapType(t, "decimal", "amount")).toString();
    expect(sql).toContain('"amount" decimal(20, 4)');
  });

  it("keeps a default of 0 on decimal", () => {
    const sql = knex.schema.createTable("t", (t) => mapType(t, "decimal", "amount", 0)).toString();
    expect(sql).toContain("default '0'");
  });

  it("still maps number to real", () => {
    const sql = knex.schema.createTable("t", (t) => mapType(t, "number", "n")).toString();
    expect(sql).toContain('"n" real');
  });
});
