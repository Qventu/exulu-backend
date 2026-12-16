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

describe("request-dependent paths", () => {
  it("fail closed: a throwing request check yields errors, not a rejection", async () => {
    const { setGraphqlSchema, runGraphqlAs, IN_PROCESS_REQUEST } = await import("./in-process");
    const needsRequest = (req: object) => {
      if (Object.keys(req).length === 0) throw new Error("Authentication failed");
      return "ok";
    };
    setGraphqlSchema(
      new GraphQLSchema({
        query: new GraphQLObjectType({
          name: "Query",
          fields: {
            guarded: {
              type: GraphQLString,
              resolve: (_s, _a, ctx) => needsRequest(ctx.req),
            },
          },
        }),
      }),
    );
    expect(Object.keys(IN_PROCESS_REQUEST)).toEqual([]);
    const result = await runGraphqlAs(user, "{ guarded }");
    expect(result.errors).toEqual([{ message: "Authentication failed" }]);
  });
});

describe("resolvers read the request only where allow-listed", () => {
  const collect = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return collect(p);
      return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
    });

  // Member access, destructuring from the context, and a resolver parameter
  // destructure that names `req`.
  const patterns = [
    /\b(context|ctx)\.req\b/g,
    /\{[^}]*\breq\b[^}]*\}\s*(:[^=]*)?=\s*(context|ctx)\b/g,
    /,\s*\{[^}]*\breq\b[^}]*\}\s*(:[^)=]*)?\)\s*(=>|\{)/g,
  ];

  // Known uses: the two super-admin validation sites. They fail closed.
  const allowed: Record<string, number> = { "src/graphql/mutations/index.ts": 2 };

  it("finds exactly the known request reads and no others", () => {
    const root = path.resolve(__dirname, "../..");
    const files = [
      ...collect(path.join(root, "src/graphql")),
      path.join(root, "ee/rbac-resolver.ts"),
    ].filter((f) => path.basename(f) !== "in-process.ts");
    expect(files.length).toBeGreaterThan(5);
    const found: Record<string, number> = {};
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      const n = patterns.reduce((sum, re) => sum + (text.match(re)?.length ?? 0), 0);
      if (n > 0) found[path.relative(root, f)] = n;
    }
    expect(found).toEqual(allowed);
  });
});
