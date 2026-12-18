import { connectorsSchema } from "./core-schema";

describe("connectors schema", () => {
  test("creates the table with pending_hosts", () => {
    expect(connectorsSchema()).toContain("CREATE TABLE IF NOT EXISTS connectors (");
    expect(connectorsSchema()).toMatch(/pending_hosts jsonb NOT NULL DEFAULT '\[\]'::jsonb,/);
  });

  test("adds pending_hosts to a connectors table created before the column existed, after the create", () => {
    const sql = connectorsSchema();
    const alter = "ALTER TABLE connectors ADD COLUMN IF NOT EXISTS pending_hosts jsonb NOT NULL DEFAULT '[]'::jsonb;";
    expect(sql).toContain(alter);
    expect(sql.indexOf(alter)).toBeGreaterThan(sql.indexOf("CREATE TABLE IF NOT EXISTS connectors"));
  });
});
