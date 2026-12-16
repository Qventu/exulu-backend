import { guardKnowledgeOperations } from "./knowledge-access";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import type { ExuluContext } from "@SRC/exulu/context";

function action(
  name: string,
  level: "read" | "write",
  id = "help",
  fields: ExuluContext["fields"] = [],
) {
  const title = id + "_items";
  const table = {
    type: "items",
    id,
    name: { singular: title, plural: title },
  } as ExuluTableDefinition;
  const resolve = jest.fn(() => "granted");
  const key = title + name;
  const operations: Record<string, any> = { [key]: resolve };
  guardKnowledgeOperations(table, { id, fields } as ExuluContext, operations, level);
  return (user: unknown) => operations[key](null, {}, { user }, {});
}

describe("direct knowledge API", () => {
  const reader = { role: { knowledge: "read", agents: "write" } };
  const writer = { role: { knowledge: "write" } };
  const agentEditor = { role: { agents: "write" } };

  it.each([
    "Pagination",
    "ById",
    "ByIds",
    "VectorSearch",
    "ChunkById",
    "Statistics",
    "EmbedderInfo",
    "EntitiesForItem",
  ])("checks read access on %s", (operation) => {
    const run = action(operation, "read");
    expect(() => run(agentEditor)).toThrow(/Knowledge read/);
    expect(() => run({ ...writer, type: "api", scope_mode: "agents" })).toThrow(/Knowledge read/);
    expect(run(reader)).toBe("granted");
    expect(run(writer)).toBe("granted");
  });

  it.each([
    "CreateOne",
    "CopyOneById",
    "UpdateOne",
    "UpdateOneById",
    "RemoveOneById",
    "RemoveOne",
    "BulkUpdateRBAC",
    "ProcessItems",
    "StartImport",
    "CancelImport",
    "ExecuteSource",
    "DeleteChunks",
    "GenerateChunks",
    "SetEmbedder",
    "ExtractEntities",
  ])("checks write access on %s before invoking the resolver", (operation) => {
    const run = action(operation, "write");
    expect(() => run(agentEditor)).toThrow(/Knowledge write/);
    expect(() => run(reader)).toThrow(/Knowledge write/);
    expect(run(writer)).toBe("granted");
    expect(run({ super_admin: true })).toBe("granted");
  });

  it("keeps the existing workspace and companion checks in force on shared operations", () => {
    const companion = { via_companion: true };
    expect(action("UpdateOneById", "write")(companion)).toBe("granted");
    expect(() => action("CreateOne", "write")(companion)).toThrow();
    expect(action("Pagination", "read", "transcriptions")({ id: 1 })).toBe("granted");
    expect(() => action("StartImport", "write", "transcriptions")(agentEditor)).toThrow();
    const memory = [
      { name: "information", type: "text" as const },
      { name: "type", type: "enum" as const, enumValues: ["NOTE"] },
    ];
    expect(action("ById", "read", "memory", memory)(agentEditor)).toBe("granted");
    expect(() => action("ProcessItems", "write", "memory", memory)(agentEditor)).toThrow();
  });
});
