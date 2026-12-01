import { parse } from "graphql";
import { ApolloServer } from "@apollo/server";
import { convertContextToTableDefinition } from "@SRC/graphql/utilities/convert-context-to-table-definition";
import {
  companionAllowedOperations,
  companionOperationGuard,
  rootFieldNames,
} from "./operation-guard";

// Mirrors what convertContextToTableDefinition returns for a context with id
// "sea_variations": the table name ends in "s", so singular === plural.
const tables = [
  { name: { singular: "sea_variations_items", plural: "sea_variations_items" } },
];
const allowed = companionAllowedOperations(tables as any);

describe("companionAllowedOperations", () => {
  test("allowlist is exactly three names per table", () =>
    expect([...allowed].sort()).toEqual(
      [
        "sea_variations_itemsById",
        "sea_variations_itemsPagination",
        "sea_variations_itemsUpdateOneById",
      ].sort(),
    ));

  test("a table with distinct singular and plural names is lower-cased like createQueries/createMutations", () => {
    const set = companionAllowedOperations([{ name: { singular: "Thing", plural: "Things" } }] as any);
    expect([...set].sort()).toEqual(["thingById", "thingsPagination", "thingsUpdateOneById"].sort());
  });

  test("names derive from a real convertContextToTableDefinition call", () => {
    const table = convertContextToTableDefinition({ id: "sea_variations", fields: [] } as any);
    expect(table.name).toEqual({ singular: "sea_variations_items", plural: "sea_variations_items" });
    expect([...companionAllowedOperations([table])].sort()).toEqual(
      [
        "sea_variations_itemsById",
        "sea_variations_itemsPagination",
        "sea_variations_itemsUpdateOneById",
      ].sort(),
    );
  });
});

describe("rootFieldNames", () => {
  const names = (q: string, op?: string) => rootFieldNames(parse(q), op);
  test("alias does not hide the field", () =>
    expect(names("{ a: usersPagination { items { id } } }")).toEqual(["usersPagination"]));
  test("fragments are expanded", () =>
    expect(
      names(
        "query { ...F } fragment F on Query { usersPagination { items { id } } sea_variations_itemsPagination { items { id } } }",
      ),
    ).toEqual(["usersPagination", "sea_variations_itemsPagination"]));
  test("inline fragments are expanded", () =>
    expect(names("{ ... on Query { __schema { types { name } } } }")).toEqual(["__schema"]));
  test("the named operation is the one inspected", () =>
    expect(
      names(
        "query A { sea_variations_itemsPagination { items { id } } } query B { usersPagination { items { id } } }",
        "B",
      ),
    ).toEqual(["usersPagination"]));
});

describe("companionOperationGuard through a real server", () => {
  const typeDefs = `#graphql
    type Row { id: ID }
    type Page { items: [Row] }
    type Type { name: String }
    type Mutated { item: Row, id: ID }
    input Empty { x: String }
    type Query {
      sea_variations_itemsPagination: Page
      usersPagination: Page
    }
    type Mutation {
      sea_variations_itemsUpdateOneById(id: ID): Mutated
      sea_variations_itemsCreateOne(input: Empty): Mutated
      sea_variations_itemsRemoveOneById(id: ID): Mutated
    }
  `;
  const calls: string[] = [];
  const hit = (name: string, value: unknown) => () => {
    calls.push(name);
    return value;
  };
  const resolvers = {
    Query: {
      sea_variations_itemsPagination: hit("page", { items: [{ id: "1" }] }),
      usersPagination: hit("users", { items: [{ id: "2" }] }),
    },
    Mutation: {
      sea_variations_itemsUpdateOneById: hit("update", { item: { id: "1" } }),
      sea_variations_itemsCreateOne: hit("create", { item: { id: "1" } }),
      sea_variations_itemsRemoveOneById: hit("remove", { id: "1" }),
    },
  };
  let server: ApolloServer<any>;
  beforeAll(async () => {
    server = new ApolloServer({
      typeDefs,
      resolvers,
      introspection: true,
      plugins: [companionOperationGuard(allowed)],
    });
    await server.start();
  });
  afterAll(() => server.stop());
  beforeEach(() => {
    calls.length = 0;
  });

  const run = async (query: string, via: boolean) => {
    const res = await server.executeOperation(
      { query },
      { contextValue: { user: via ? { id: 1, via_companion: true } : { id: 1 } } },
    );
    if (res.body.kind !== "single") throw new Error("unexpected incremental result");
    return res.body.singleResult;
  };

  const allowedOps = [
    "{ sea_variations_itemsPagination { items { id } } }",
    'mutation { sea_variations_itemsUpdateOneById(id: "1") { item { id } } }',
    "{ __typename }",
  ];
  test.each(allowedOps)("companion: allowed %s resolves", async (q) => {
    const r = await run(q, true);
    expect(r.errors).toBeUndefined();
  });

  const refused = [
    "{ usersPagination { items { id } } }",
    "mutation { sea_variations_itemsCreateOne(input: {}) { item { id } } }",
    'mutation { sea_variations_itemsRemoveOneById(id: "1") { id } }',
    "{ __schema { types { name } } }",
    '{ __type(name: "Query") { name } }',
    "{ sea_variations_itemsPagination { items { id } } usersPagination { items { id } } }",
  ];
  test.each(refused)("companion: refused %s", async (q) => {
    const r = await run(q, true);
    expect(r.errors?.[0].extensions?.code).toBe("FORBIDDEN");
    expect(r.errors?.[0].message).toBe("This operation is not available through the companion server.");
    expect(calls).toEqual([]);
  });

  test.each([...allowedOps, ...refused])("without via_companion: %s behaves as before", async (q) => {
    const r = await run(q, false);
    expect(r.errors).toBeUndefined();
  });

  test("companion: unknown operationName is refused by the guard (or by Apollo before it)", async () => {
    const q = "query A { sea_variations_itemsPagination { items { id } } } query B { usersPagination { items { id } } }";
    const res = await server.executeOperation(
      { query: q, operationName: "C" },
      { contextValue: { user: { id: 1, via_companion: true } } },
    );
    if (res.body.kind !== "single") throw new Error("unexpected incremental result");
    const errors = res.body.singleResult.errors as any[];
    expect(errors).toBeDefined();
    expect(errors[0].extensions.code).toBe("FORBIDDEN");
    expect(calls).toEqual([]);
  });

  test("hook refuses via_companion when no operation was resolved", async () => {
    const hooks: any = await companionOperationGuard(allowed).requestDidStart!({} as any);
    const ctx = (user: any) => ({
      contextValue: { user },
      document: parse("{ sea_variations_itemsPagination { items { id } } }"),
      operation: undefined,
    });
    await expect(hooks.didResolveOperation(ctx({ id: 1, via_companion: true }))).rejects.toMatchObject({
      extensions: { code: "FORBIDDEN", http: { status: 403 } },
    });
    await expect(hooks.didResolveOperation(ctx({ id: 1 }))).resolves.toBeUndefined();
  });

  test("hook refuses via_companion when the operation has no root fields", async () => {
    const hooks: any = await companionOperationGuard(allowed).requestDidStart!({} as any);
    const document = parse("{ __typename }");
    const operation: any = { ...document.definitions[0], selectionSet: { kind: "SelectionSet", selections: [] } };
    await expect(
      hooks.didResolveOperation({ contextValue: { user: { via_companion: true } }, document, operation }),
    ).rejects.toMatchObject({ extensions: { code: "FORBIDDEN" } });
  });

  test("a refusal is HTTP 403", async () => {
    const res = await server.executeOperation(
      { query: "{ usersPagination { items { id } } }" },
      { contextValue: { user: { id: 1, via_companion: true } } },
    );
    expect(res.http.status).toBe(403);
  });

  test("without via_companion an unknown operationName behaves as before", async () => {
    const q = "query A { sea_variations_itemsPagination { items { id } } } query B { usersPagination { items { id } } }";
    const res = await server.executeOperation(
      { query: q, operationName: "C" },
      { contextValue: { user: { id: 1 } } },
    );
    if (res.body.kind !== "single") throw new Error("x");
    expect(res.body.singleResult.errors?.[0].extensions?.code).not.toBe("FORBIDDEN");
  });
});
