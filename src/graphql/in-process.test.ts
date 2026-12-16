import fs from "fs";
import path from "path";
import {
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
} from "graphql";
import type { User } from "@EXULU_TYPES/models/user";

jest.mock("@SRC/postgres/client", () => ({
  postgresClient: jest.fn(async () => ({ db: { fake: "db" } })),
}));

const buildSchema = () =>
  new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "Query",
      fields: {
        hello: { type: GraphQLString, resolve: () => "world" },
        whoami: {
          type: GraphQLString,
          resolve: (_s, _a, ctx) => String(ctx.user.id),
        },
      },
    }),
  });

const user = { id: 42, super_admin: false } as unknown as User;

describe("runGraphqlAs", () => {
  it("reports not ready before a schema is set", async () => {
    let run: typeof import("./in-process").runGraphqlAs;
    jest.isolateModules(() => {
      run = require("./in-process").runGraphqlAs;
    });
    expect(await run!(user, "{ hello }")).toEqual({
      errors: [{ message: "GraphQL schema is not ready." }],
    });
  });

  it("returns data and passes the user as context.user", async () => {
    const { setGraphqlSchema, runGraphqlAs } = await import("./in-process");
    setGraphqlSchema(buildSchema());
    const result = await runGraphqlAs(user, "{ hello whoami }");
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({ hello: "world", whoami: "42" });
  });
});

describe("resolvers do not read the request", () => {
  const collect = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return collect(p);
      return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
    });

  it("no non-test file under src/graphql or ee/rbac-resolver.ts uses context.req or ctx.req", () => {
    const root = path.resolve(__dirname, "../..");
    const files = [
      ...collect(path.join(root, "src/graphql")),
      path.join(root, "ee/rbac-resolver.ts"),
    ];
    expect(files.length).toBeGreaterThan(5);
    const offenders = files.filter((f) =>
      /\b(context|ctx)\.req\b/.test(fs.readFileSync(f, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
