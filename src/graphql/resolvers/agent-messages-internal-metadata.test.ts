/**
 * Stored turn context (metadata.turnContext: memory recall + session-file listing) must not leave
 * the server through the generic agent_messages resolvers. Every read and write resolver hands its
 * rows to finalizeRequestedFields, so the queries are driven here end to end against a stub db,
 * the mutations' shared exit (finalizeRequestedFields) directly, and statistics grouped by
 * content through its resolver.
 */
import Knex from "knex";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import { createQueries } from "./index";
import { finalizeRequestedFields } from "../utilities/sanitize-and-hydrate-fields";

const knex = Knex({ client: "pg" });

const agentMessages = {
  type: "agent_messages",
  name: { singular: "agent_message", plural: "agent_messages" },
  fields: [
    { name: "content", type: "text" },
    { name: "title", type: "text" },
    { name: "user", type: "number" },
    { name: "session", type: "text" },
    { name: "message_id", type: "text" },
  ],
} as unknown as ExuluTableDefinition;

const BLOCK = "<turn-context>\n\nRecalled memory: private note of another user\n\n</turn-context>";
const storedContent = () =>
  JSON.stringify({
    id: "u1",
    role: "user",
    metadata: { turnContext: BLOCK, createdAt: "2026-12-12T09:41:00Z" },
    parts: [{ type: "text", text: "is the part in stock?" }],
  });
const row = () => ({ id: "row-1", content: storedContent(), title: "User", session: "s1" });

const expectStripped = (content: unknown) => {
  expect(typeof content).toBe("string");
  expect(content as string).not.toContain("turnContext");
  expect(content as string).not.toContain("Recalled memory");
  expect(JSON.parse(content as string)).toEqual({
    id: "u1",
    role: "user",
    metadata: { createdAt: "2026-12-12T09:41:00Z" },
    parts: [{ type: "text", text: "is the part in stock?" }],
  });
};

/** Real Knex query building; awaiting (or .first()) resolves to the fixture rows. */
const stubDb = (rows: any[]) => {
  const db: any = (name: string) => {
    const qb: any = knex(name);
    qb.then = (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject);
    qb.first = () => Promise.resolve(rows[0]);
    return qb;
  };
  db.from = db;
  db.raw = knex.raw.bind(knex);
  return db;
};

const info = (wrapper: "item" | "items" | null) => {
  const fields = [{ name: { value: "id" } }, { name: { value: "content" } }, { name: { value: "title" } }];
  return {
    operation: {
      selectionSet: {
        selections: [
          {
            selectionSet: {
              selections: wrapper ? [{ name: { value: wrapper }, selectionSet: { selections: fields } }] : fields,
            },
          },
        ],
      },
    },
  };
};

const user = { id: 7, super_admin: false, role: { id: "r1" } } as any;
const resolvers = () => createQueries(agentMessages, [], []) as Record<string, any>;

describe("agent_messages resolvers strip stored turn context", () => {
  // applyAccessControl logs every call.
  beforeEach(() => jest.spyOn(console, "log").mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it("agent_messageById", async () => {
    const result = await resolvers().agent_messageById({}, { id: "row-1" }, { db: stubDb([row()]), user }, info("item"));
    expectStripped(result.content);
  });

  it("agent_messageByIds", async () => {
    const result = await resolvers().agent_messageByIds({}, { ids: ["row-1"] }, { db: stubDb([row(), row()]), user }, info("items"));
    const items = await Promise.all(result);
    expect(items).toHaveLength(2);
    for (const item of items) expectStripped(item.content);
  });

  it("agent_messageOne", async () => {
    const result = await resolvers().agent_messageOne({}, { filters: [] }, { db: stubDb([row()]), user }, info("item"));
    expectStripped(result.content);
  });

  it("agent_messagesPagination", async () => {
    const result = await resolvers().agent_messagesPagination(
      {},
      { limit: 10, page: 1, filters: [] },
      { db: stubDb([row(), row()]), user },
      info("items"),
    );
    const items = await Promise.all(await result.items);
    expect(items).toHaveLength(2);
    for (const item of items) expectStripped(item.content);
  });

  it("agent_messagesStatistics grouped by content", async () => {
    const result = await resolvers().agent_messagesStatistics(
      {},
      { groupBy: "content" },
      { db: stubDb([{ content: storedContent(), value: "2" }]), user },
    );
    expect(result).toHaveLength(1);
    expectStripped(result[0].group);
    expect(result[0].value).toBe("2");
  });

  it("finalizeRequestedFields (the exit of every agent_messages mutation) strips a single row", async () => {
    const result = await finalizeRequestedFields({
      args: {},
      table: agentMessages,
      requestedFields: ["id", "content"],
      contexts: [],
      tools: [],
      result: row(),
      user,
    });
    expectStripped(result.content);
  });

  it("leaves the content of other tables alone", async () => {
    const other = { ...agentMessages, type: "items", name: { singular: "note", plural: "notes" } } as unknown as ExuluTableDefinition;
    const content = storedContent();
    const result = await finalizeRequestedFields({
      args: {},
      table: other,
      requestedFields: ["id", "content"],
      contexts: [],
      tools: [],
      result: { id: "n1", content },
      user,
    });
    expect(result.content).toBe(content);
  });
});
