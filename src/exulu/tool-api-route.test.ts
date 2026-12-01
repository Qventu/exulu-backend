import express from "express";
import request from "supertest";
import { z } from "zod";

import { ExuluTool } from "./tool";
import { registerToolApiRoutes, toolConfigDefaults, type ToolApiRouteDeps } from "./tool-api-route";

const USER = { id: 7, type: "user" } as any;

const makeTool = (over: Partial<ConstructorParameters<typeof ExuluTool>[0]> = {}) =>
  new ExuluTool({
    id: "echo_tool",
    name: "Echo",
    description: "Echoes its input.",
    type: "function",
    config: [],
    inputSchema: z.object({ text: z.string() }),
    api: { enabled: true },
    execute: async (inputs: any) => ({ result: JSON.stringify({ text: inputs.text }) }),
    ...over,
  });

const app = (tools: ExuluTool[], over: Partial<ToolApiRouteDeps> = {}) => {
  const server = express();
  server.use(express.json());
  registerToolApiRoutes(server, {
    authenticate: async () => ({ user: USER }),
    tools,
    ...over,
  });
  return server;
};

describe("ExuluTool api option", () => {
  it("is off unless the tool opts in", () => {
    expect(makeTool({ api: undefined }).api).toEqual({ enabled: false });
    expect(makeTool({ api: {} }).api).toEqual({ enabled: false });
    expect(makeTool().api).toEqual({ enabled: true });
  });

  it("refuses api.enabled together with a variable config param", () => {
    expect(() =>
      makeTool({ config: [{ name: "api_key", description: "key", type: "variable" }] }),
    ).toThrow(/api\.enabled is not possible/);
  });
});

describe("POST /tools/:id", () => {
  it("runs the tool and returns its result", async () => {
    const res = await request(app([makeTool()])).post("/tools/echo_tool").send({ text: "hi" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ result: JSON.stringify({ text: "hi" }) });
  });

  it("404s for an unknown tool and for one that did not opt in, alike", async () => {
    const closed = makeTool({ api: { enabled: false } });
    const unknown = await request(app([closed])).post("/tools/nope").send({});
    const notEnabled = await request(app([closed])).post("/tools/echo_tool").send({ text: "hi" });
    expect(unknown.status).toBe(404);
    expect(notEnabled.status).toBe(404);
    expect(notEnabled.body).toEqual(unknown.body);
  });

  it("does not run a closed tool even for an authenticated caller", async () => {
    const execute = jest.fn(async () => ({ result: "x" }));
    await request(app([makeTool({ api: { enabled: false }, execute })]))
      .post("/tools/echo_tool")
      .send({ text: "hi" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("401s without a user and does not run the tool", async () => {
    const execute = jest.fn(async () => ({ result: "x" }));
    const res = await request(
      app([makeTool({ execute })], {
        authenticate: async () => ({ error: true, code: 401, message: "Authentication required" }),
      }),
    )
      .post("/tools/echo_tool")
      .send({ text: "hi" });
    expect(res.status).toBe(401);
    expect(execute).not.toHaveBeenCalled();
  });

  it("403s for an API key that is scoped to agents", async () => {
    const res = await request(
      app([makeTool()], {
        authenticate: async () => ({ user: { id: 9, type: "api", scope_mode: "agents" } as any }),
      }),
    )
      .post("/tools/echo_tool")
      .send({ text: "hi" });
    expect(res.status).toBe(403);
  });

  it("lets an unscoped API key through", async () => {
    const res = await request(
      app([makeTool()], {
        authenticate: async () => ({ user: { id: 9, type: "api", scope_mode: "admin" } as any }),
      }),
    )
      .post("/tools/echo_tool")
      .send({ text: "hi" });
    expect(res.status).toBe(200);
  });

  it("400s with the issues when the body does not match the input schema", async () => {
    const res = await request(app([makeTool()])).post("/tools/echo_tool").send({ text: 5 });
    expect(res.status).toBe(400);
    expect(res.body.issues[0].path).toBe("text");
  });

  it("passes the caller as user and never a user from the body", async () => {
    let seen: any;
    const tool = makeTool({
      execute: async (inputs: any) => {
        seen = inputs;
        return { result: "ok" };
      },
    });
    await request(app([tool]))
      .post("/tools/echo_tool")
      .send({ text: "hi", user: { id: 1, super_admin: true }, exuluConfig: { x: 1 } });
    expect(seen.user).toBe(USER);
    expect(seen.exuluConfig).toBeUndefined();
    expect(seen.text).toBe("hi");
    expect(seen.sessionID).toBeUndefined();
  });

  it("ignores the body of a tool without an input schema", async () => {
    let seen: any;
    const tool = makeTool({
      inputSchema: undefined,
      execute: async (inputs: any) => {
        seen = inputs;
        return { result: "ok" };
      },
    });
    await request(app([tool])).post("/tools/echo_tool").send({ user: { id: 1 }, anything: true });
    expect(seen.user).toBe(USER);
    expect(seen.anything).toBeUndefined();
  });

  it("hands the tool its config defaults, contexts by id and the upload helper", async () => {
    let seen: any;
    const upload = async () => ({ url: "u", key: "k" });
    const tool = makeTool({
      config: [
        { name: "limit", description: "max rows", type: "number", default: 5 },
        { name: "label", description: "no default", type: "string" },
      ],
      execute: async (inputs: any) => {
        seen = inputs;
        return { result: "ok" };
      },
    });
    await request(
      app([tool], { contexts: [{ id: "ctx_a" } as any], buildUpload: () => upload }),
    )
      .post("/tools/echo_tool")
      .send({ text: "hi" });
    expect(seen.toolVariablesConfig).toEqual({ limit: 5 });
    expect(Object.keys(seen.contexts)).toEqual(["ctx_a"]);
    expect(seen.upload).toBe(upload);
    expect(toolConfigDefaults(tool)).toEqual({ limit: 5 });
  });

  it("hands the tool an artifacts helper built for THIS caller and THIS tool", async () => {
    let seen: any;
    const artifacts = { read: async () => ({}) };
    const buildArtifacts = jest.fn(() => artifacts);
    const tool = makeTool({
      execute: async (inputs: any) => {
        seen = inputs;
        return { result: "ok" };
      },
    });
    await request(app([tool], { buildArtifacts })).post("/tools/echo_tool").send({ text: "hi" });
    expect(seen.artifacts).toBe(artifacts);
    // The read is checked against the caller and recorded under the tool: both
    // must be the real ones, not something a request body could name.
    expect(buildArtifacts).toHaveBeenCalledWith(USER, { id: tool.id, name: tool.name });
  });

  it("returns the last real value of a generator tool, not interim progress", async () => {
    const tool = makeTool({
      execute: async function* () {
        yield { status: "reading", filename: "a.pdf", pagesDone: 1, pagesTotal: 2 } as any;
        yield { result: "final" };
      },
    });
    const res = await request(app([tool])).post("/tools/echo_tool").send({ text: "hi" });
    expect(res.body).toEqual({ result: "final" });
  });

  it("500s with the message when the tool throws, and still records the call", async () => {
    const onCall = jest.fn(async () => {});
    const tool = makeTool({
      execute: async () => {
        throw new Error("template missing");
      },
    });
    const res = await request(app([tool], { onCall })).post("/tools/echo_tool").send({ text: "hi" });
    expect(res.status).toBe(500);
    expect(res.body.detail).toBe("template missing");
    expect(onCall).toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
  });

  it("records a successful call with input and output", async () => {
    const onCall = jest.fn(async () => {});
    await request(app([makeTool()], { onCall })).post("/tools/echo_tool").send({ text: "hi" });
    expect(onCall).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "ok",
        input: { text: "hi" },
        output: { result: JSON.stringify({ text: "hi" }) },
        user: USER,
      }),
    );
  });

  it("does not answer 200 when recording the call fails", async () => {
    const res = await request(
      app([makeTool()], {
        onCall: async () => {
          throw new Error("audit sink down");
        },
      }),
    )
      .post("/tools/echo_tool")
      .send({ text: "hi" });
    expect(res.status).toBe(500);
  });
});
