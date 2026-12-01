/**
 * A refusal at admission is thrown inside Apollo's context function. Apollo
 * keeps a GraphQLError thrown there as it is (a plain Error becomes "Context
 * creation failed: ..." with HTTP 500), so the status comes from its
 * extensions. Real ApolloServer + express middleware, as wired in routes.ts.
 */
import express from "express";
import request from "./test-server";
import { ApolloServer } from "@apollo/server";
import { expressMiddleware } from "@as-integrations/express5";

import { admitCompanionUser, companionRequestState } from "./request";

const KEY = "k".repeat(32);
const users: Record<string, any> = {
  ext: { id: 7, email: "a@b.c", role: { name: "external" } },
  staff: { id: 1, email: "s@b.c", role: { name: "default" } },
};

let app: express.Express;
let server: ApolloServer<any>;
const prevKey = process.env.EXULU_COMPANION_KEY;

beforeAll(async () => {
  process.env.EXULU_COMPANION_KEY = KEY;
  server = new ApolloServer({
    typeDefs: "type Query { me: ID }",
    resolvers: { Query: { me: (_p: any, _a: any, ctx: any) => String(ctx.user.id) } },
  });
  await server.start();
  app = express();
  app.use(
    "/graphql",
    express.json(),
    expressMiddleware(server, {
      context: async ({ req }) => ({
        user: admitCompanionUser(companionRequestState(req.headers), users[String(req.headers["x-user"])]),
      }),
    }),
  );
});

afterAll(async () => {
  await server.stop();
  if (prevKey === undefined) delete process.env.EXULU_COMPANION_KEY;
  else process.env.EXULU_COMPANION_KEY = prevKey;
});

const post = (who: string, key?: string) => {
  const r = request(app).post("/graphql").set("content-type", "application/json").set("x-user", who);
  return (key === undefined ? r : r.set("x-exulu-companion", key)).send({ query: "{ me }" });
};

describe("admission refusals through Apollo", () => {
  it("a wrong key answers 403 FORBIDDEN with the message", async () => {
    const res = await post("ext", "x".repeat(32));
    expect(res.status).toBe(403);
    expect(res.body.errors[0].message).toBe("Companion key rejected.");
    expect(res.body.errors[0].extensions.code).toBe("FORBIDDEN");
  });

  it("a staff account with a valid key answers 403 FORBIDDEN with the message", async () => {
    const res = await post("staff", KEY);
    expect(res.status).toBe(403);
    expect(res.body.errors[0].message).toBe("This account cannot be used through the companion server.");
    expect(res.body.errors[0].extensions.code).toBe("FORBIDDEN");
  });

  it("an external account with a valid key is admitted", async () => {
    const res = await post("ext", KEY);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ me: "7" });
  });

  it("without the header nothing changes", async () => {
    const res = await post("staff");
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ me: "1" });
  });
});
