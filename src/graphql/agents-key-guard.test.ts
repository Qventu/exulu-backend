import { parse, Kind, type OperationDefinitionNode } from "graphql";
import { ApolloServer } from "@apollo/server";
import { AGENTS_KEY_REFUSAL, agentsKeyMayRun, agentsKeyOperationGuard } from "./agents-key-guard";

const AGENT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const mayRun = (query: string, variables: Record<string, unknown> = {}, agentIds = [AGENT]) => {
  const document = parse(query);
  const operation = document.definitions.find(
    (def): def is OperationDefinitionNode => def.kind === Kind.OPERATION_DEFINITION,
  );
  return agentsKeyMayRun(document, operation, variables, agentIds);
};

describe("agentsKeyMayRun: what an embedded chat needs", () => {
  test("opening a conversation", () =>
    expect(
      mayRun("mutation($input: agent_sessionInput!){ agent_sessionsCreateOne(input:$input){ item { id } } }", {
        input: { agent: AGENT },
      }),
    ).toBe(true));

  test("rating an answer", () =>
    expect(mayRun("mutation($input: feedbackInput!){ feedbackCreateOne(input:$input){ item { id } } }")).toBe(true));

  test("the greeting of an agent on the allowlist, id as variable or literal", () => {
    const fields = "{ id name welcomemessage welcomemessage_translations __typename }";
    expect(mayRun(`query($id: ID!){ agentById(id:$id) ${fields} }`, { id: AGENT })).toBe(true);
    expect(mayRun(`{ agentById(id:"${AGENT}") ${fields} }`)).toBe(true);
    expect(mayRun(`query($id: ID!){ a: agentById(id:$id) { w: welcomemessage } }`, { id: AGENT })).toBe(true);
  });

  test("the starter questions of an agent on the allowlist, and whether it suggests follow-ups", () => {
    expect(mayRun(`query($id: ID!){ agentById(id:$id) { examples suggestions_enabled } }`, { id: AGENT })).toBe(true);
    expect(mayRun(`query($id: ID!){ agentById(id:$id) { examples } }`, { id: OTHER })).toBe(false);
  });
});

describe("agentsKeyMayRun: everything else is refused", () => {
  test("the agent's instructions, tools or model", () => {
    for (const field of ["instructions", "tools", "model", "memory", "RBAC { type }"]) {
      expect(mayRun(`query($id: ID!){ agentById(id:$id){ welcomemessage ${field} } }`, { id: AGENT })).toBe(false);
    }
  });

  test("a field hidden in a fragment or behind an alias", () => {
    expect(
      mayRun(`query($id: ID!){ agentById(id:$id){ ...F } } fragment F on agent { name instructions }`, { id: AGENT }),
    ).toBe(false);
    expect(mayRun(`query($id: ID!){ agentById(id:$id){ ... on agent { instructions } } }`, { id: AGENT })).toBe(false);
    expect(mayRun(`query($id: ID!){ agentById(id:$id){ welcomemessage: instructions } }`, { id: AGENT })).toBe(false);
  });

  test("an agent that is not on the key's allowlist", () => {
    expect(mayRun(`query($id: ID!){ agentById(id:$id){ welcomemessage } }`, { id: OTHER })).toBe(false);
    expect(mayRun(`{ agentById(id:"${OTHER}"){ welcomemessage } }`)).toBe(false);
    expect(mayRun(`query($id: ID!){ agentById(id:$id){ welcomemessage } }`, {})).toBe(false);
    expect(mayRun(`{ agentById{ welcomemessage } }`)).toBe(false);
    expect(mayRun(`query($id: ID!){ agentById(id:$id){ welcomemessage } }`, { id: AGENT }, [])).toBe(false);
  });

  test("one allowed and one refused field in the same operation", () =>
    expect(
      mayRun(`query($id: ID!){ agentById(id:$id){ welcomemessage } agentsPagination { items { id } } }`, { id: AGENT }),
    ).toBe(false));

  test("lists, other tables, introspection", () => {
    for (const query of [
      "{ agentsPagination { items { id instructions } } }",
      "{ usersPagination { items { id } } }",
      "{ agent_sessionsPagination { items { id } } }",
      "{ __schema { types { name } } }",
      '{ __type(name:"agent") { fields { name } } }',
      "query { ...Q } fragment Q on Query { agentsPagination { items { id } } }",
    ]) {
      expect(mayRun(query)).toBe(false);
    }
  });

  test("other mutations, and a created row read back beyond its id", () => {
    expect(mayRun("mutation($id: ID!, $input: agentInput!){ agentsUpdateOneById(id:$id, input:$input){ item { id } } }")).toBe(false);
    expect(mayRun("mutation($input: agentInput!){ agentsCreateOne(input:$input){ item { id } } }")).toBe(false);
    expect(mayRun("mutation($input: agent_sessionInput!){ agent_sessionsCreateOne(input:$input){ item { id title } } }")).toBe(false);
    expect(mayRun("mutation($input: agent_sessionInput!){ agent_sessionsCreateOne(input:$input){ item { id } job } }")).toBe(false);
    // a query cannot use a mutation's name, nor the other way round
    expect(mayRun("{ agent_sessionsCreateOne { item { id } } }")).toBe(false);
    expect(mayRun(`mutation { agentById(id:"${AGENT}"){ id } }`)).toBe(false);
  });

  test("an operation that was not resolved, or has only __typename", () => {
    expect(agentsKeyMayRun(parse("{ __typename }"), undefined, {}, [AGENT])).toBe(false);
    expect(mayRun("{ __typename }")).toBe(false);
  });
});

describe("agentsKeyOperationGuard in a server", () => {
  const typeDefs = `
    type agent { id: ID name: String welcomemessage: String instructions: String }
    type Query { agentById(id: ID!): agent agentsPagination: [agent] }
  `;
  const resolvers = {
    Query: {
      agentById: (_: unknown, { id }: { id: string }) => ({ id, name: "A", welcomemessage: "Hi", instructions: "secret" }),
      agentsPagination: () => [{ id: AGENT, instructions: "secret" }],
    },
  };
  const server = new ApolloServer<any>({ typeDefs, resolvers, plugins: [agentsKeyOperationGuard() as any] });
  const run = async (query: string, user: any, variables?: Record<string, unknown>) => {
    const res = await server.executeOperation({ query, variables }, { contextValue: { user } });
    return res.body.kind === "single" ? res.body.singleResult : undefined;
  };
  const agentsKey = { id: 3, type: "api", scope_mode: "agents", agent_ids: [AGENT] };

  test("an agents key reads the greeting of its agent", async () => {
    const result = await run(`query($id: ID!){ agentById(id:$id){ welcomemessage } }`, agentsKey, { id: AGENT });
    expect(result?.errors).toBeUndefined();
    expect(result?.data).toEqual({ agentById: { welcomemessage: "Hi" } });
  });

  test("an agents key is refused the instructions, and nothing is resolved", async () => {
    const result = await run(`query($id: ID!){ agentById(id:$id){ instructions } }`, agentsKey, { id: AGENT });
    expect(result?.errors?.[0]?.message).toBe(AGENTS_KEY_REFUSAL);
    expect(result?.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    expect(result?.data).toBeUndefined();
    const list = await run(`{ agentsPagination { id } }`, agentsKey);
    expect(list?.errors?.[0]?.message).toBe(AGENTS_KEY_REFUSAL);
  });

  test("people and platform keys are not affected", async () => {
    for (const user of [
      { id: 1, type: "user" },
      { id: 2, type: "api", scope_mode: "admin" },
      { id: 4, type: "api" },
    ]) {
      const result = await run(`{ agentsPagination { id instructions } }`, user);
      expect(result?.errors).toBeUndefined();
    }
  });
});
