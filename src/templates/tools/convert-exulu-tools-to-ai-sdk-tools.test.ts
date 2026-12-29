import { createTurnLedger } from "@SRC/exulu/optimization-ledger";
import { convertToModelMessages, streamText, type UIMessage } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { screenshotInput } from "@EE/sidekick/render-artifact";
import {
  buildToolModelOutput,
  convertExuluToolsToAiSdkTools,
  OUTPUT_OFFLOAD_EXEMPT_TOOL_IDS,
} from "./convert-exulu-tools-to-ai-sdk-tools";
import { createAgenticRetrievalTool } from "@EE/agentic-retrieval/pipeline/index";
import { postgresClient } from "@SRC/postgres/client";
import { createSessionSandbox } from "@EE/invoke-skills/create-sandbox";
import { resolveSandboxProjectId } from "@EE/invoke-skills/project-sync";
import { createRunSkillActionTool } from "@EE/invoke-skills/skill-actions/tool";
import {
  __clearRequestDeclarationCache,
  declarationFromBytes,
  type LoadedRequestActions,
  type PinnedSkillActions,
} from "@EE/invoke-skills/skill-actions/load";
import { sendRequestAction } from "@EE/invoke-skills/skill-actions/request-sender";
import { getS3ObjectBytesWithInfo, headS3ObjectExact } from "@SRC/uppy";
import { getAuditLogger } from "@SRC/exulu/audit/logger";
import { AUDIT_EVENT_TYPES } from "@SRC/exulu/audit/event";
import { promises as fsp } from "node:fs";
import os from "node:os";
import { join as pathJoin } from "node:path";

jest.mock("@EE/agentic-retrieval/pipeline/index", () => ({
  createAgenticRetrievalTool: jest.fn(() => ({
    id: "agentic_context_search",
    name: "Context Search",
    description: "d",
    type: "context",
    category: "contexts",
    needsApproval: false,
    config: [],
    tool: { execute: jest.fn() },
  })),
}));
jest.mock("./session-file-read-tool", () => ({ createSessionFileReadTool: jest.fn(() => undefined) }));
jest.mock("./parse-document-tool", () => ({ createParseDocumentTool: jest.fn().mockReturnValue(undefined) }));
jest.mock("./view-document-page-tool", () => ({ createViewDocumentPageTool: jest.fn().mockReturnValue(undefined) }));
jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn() }));

// Additional mocks to prevent import-time failures from heavy side-effect modules
jest.mock("@EE/invoke-skills/create-sandbox", () => ({ createSessionSandbox: jest.fn() }));
jest.mock("@EE/invoke-skills/project-sync", () => ({ resolveSandboxProjectId: jest.fn(async () => null) }));
jest.mock("@SRC/uppy", () => ({
  getPresignedUrl: jest.fn(),
  headS3ObjectExact: jest.fn(),
  getS3ObjectBytesWithInfo: jest.fn(),
}));
jest.mock("@EE/invoke-skills/skill-actions/request-sender", () => ({
  ...jest.requireActual("@EE/invoke-skills/skill-actions/request-sender"),
  sendRequestAction: jest.fn(),
}));
jest.mock("@SRC/exulu/tool-output-offload", () => ({ guardToolOutput: jest.fn(async (v: unknown) => v) }));
jest.mock("@SRC/exulu/statistics", () => ({ updateStatistic: jest.fn() }));
jest.mock("@SRC/exulu/audit/logger", () => ({
  getAuditLogger: jest.fn(() => ({ shouldAuditTool: () => true, failClosed: false })),
}));
jest.mock("@SRC/exulu/audit/emit-tool-call", () => ({ emitToolCallAudit: jest.fn(async () => undefined) }));

jest.mock("@EE/invoke-skills/skill-actions/tool", () => {
  const actual = jest.requireActual("@EE/invoke-skills/skill-actions/tool");
  return { ...actual, createRunSkillActionTool: jest.fn(actual.createRunSkillActionTool) };
});

const factory = createAgenticRetrievalTool as jest.Mock;

function mockProjectRow(row: unknown) {
  (postgresClient as jest.Mock).mockResolvedValue({
    db: { from: () => ({ where: () => ({ first: async () => row }) }) },
  });
}

const docsContext = { id: "docs", name: "Docs" } as never;
const otherContext = { id: "other", name: "Other" } as never;
const model = {} as never;

const PROJECT_ROW = {
  id: "p1",
  name: "Modernization",
  description: "desc",
  custom_instructions: "check norms",
  project_items: ["docs/i1", "docs/i2"],
};

beforeEach(() => {
  factory.mockClear();
  mockProjectRow(PROJECT_ROW);
});

const agenticEntry = {
  id: "agentic_context_search",
  name: "Context Search",
  description: "d",
  type: "context",
  category: "contexts",
  config: [],
  tool: { execute: jest.fn() },
} as never;

const call = (currentTools: unknown[], opts?: { project?: string; disabledTools?: string[]; agent?: unknown; user?: unknown }) =>
  convertExuluToolsToAiSdkTools(
    currentTools as never, [], [], [], [],
    [docsContext, otherContext] as never, opts?.user as never, undefined, undefined, undefined,
    opts?.project, undefined, model, opts?.agent as never, undefined, undefined,
    opts?.disabledTools,
  );

describe("project → agentic retrieval wiring", () => {
  it("Case 2: agent HAS the tool → factory receives projectScope, tool replaced in place", async () => {
    const tools = await call([agenticEntry], { project: "p1" });
    expect(factory).toHaveBeenCalledTimes(1);
    const opts = factory.mock.calls[0][0];
    expect(opts.projectScope).toMatchObject({
      id: "p1",
      name: "Modernization",
      customInstructions: "check norms",
      items: ["docs/i1", "docs/i2"],
    });
    expect(Object.keys(tools)).toEqual(["Context_Search"]);
  });

  it("Case 1: agent lacks the tool → project-scoped instance pushed with project items preselected", async () => {
    const tools = await call([], { project: "p1" });
    expect(factory).toHaveBeenCalledTimes(1);
    const opts = factory.mock.calls[0][0];
    expect(opts.preselected).toEqual(["docs/i1", "docs/i2"]);
    expect(opts.contexts.map((c: { id: string }) => c.id)).toEqual(["docs"]);
    expect(Object.keys(tools)).toEqual(["Context_Search"]);
  });

  it("unlicensed (factory returns undefined) → no tool at all, no legacy fallback", async () => {
    factory.mockReturnValueOnce(undefined);
    const tools = await call([], { project: "p1" });
    expect(Object.keys(tools)).toEqual([]);
  });

  it("empty project_items → no injection", async () => {
    mockProjectRow({ ...PROJECT_ROW, project_items: [] });
    const tools = await call([], { project: "p1" });
    expect(factory).not.toHaveBeenCalled();
    expect(Object.keys(tools)).toEqual([]);
  });

  it("disabledTools contains agentic_context_search → no project load, no injection", async () => {
    const tools = await call([], { project: "p1", disabledTools: ["agentic_context_search"] });
    expect(factory).not.toHaveBeenCalled();
    expect(Object.keys(tools)).toEqual([]);
  });

  it("project_items arriving as a JSON string is parsed defensively", async () => {
    mockProjectRow({ ...PROJECT_ROW, project_items: JSON.stringify(["docs/i1"]) });
    await call([], { project: "p1" });
    expect(factory.mock.calls[0][0].preselected).toEqual(["docs/i1"]);
  });
});

describe("tool-output offload exemption (agentic retrieval)", () => {
  const guardMock = jest.requireMock("@SRC/exulu/tool-output-offload")
    .guardToolOutput as jest.Mock;

  const emailEntry = {
    id: "email",
    name: "Email",
    description: "d",
    type: "utility",
    category: "utilities",
    config: [],
    tool: { execute: jest.fn(async () => "ok") },
  } as never;

  const drain = async (gen: AsyncGenerator<unknown>) => {
    const out: unknown[] = [];
    for await (const v of gen) out.push(v);
    return out;
  };

  beforeEach(() => {
    guardMock.mockClear();
  });

  it("streams a bounded screenshot thumbnail to chat while the model gets only the report", async () => {
    const id = "sidekick_artifact_screenshot";
    const output = { result: "Captured", attached: true, thumbnail: "data:image/jpeg;base64,/9j/AAAA" };
    const tools = await call([{
      id, name: id, description: "Screenshot", type: "function", category: "sidekick",
      config: [], tool: { inputSchema: screenshotInput, execute: async () => output },
    }]) as any;
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "tool-call", toolCallId: "c1", toolName: id, input: '{"filename":"report.html"}' },
            {
              type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            },
          ],
        }),
      }),
    });
    const turn = streamText({ model, tools, prompt: "Check report.html" });
    let history: UIMessage[] = [];
    const chunks = [];
    const reader = turn.toUIMessageStream({
      onFinish: ({ messages }) => { history = messages; },
    }).getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    expect(chunks).toContainEqual(expect.objectContaining({ type: "tool-input-available", toolName: id }));
    expect(chunks).toContainEqual(expect.objectContaining({ type: "tool-output-available", output }));
    expect(history[0]?.parts).toContainEqual(expect.objectContaining({ type: "tool-" + id, output }));
    expect(guardMock).not.toHaveBeenCalled();
    for (const messages of [(await turn.response).messages, await convertToModelMessages(history, { tools })]) {
      expect(JSON.stringify(messages)).toContain("Captured");
      expect(JSON.stringify(messages)).not.toContain(output.thumbnail);
    }
  });

  it("agentic_context_search output is NOT routed through guardToolOutput", async () => {
    const tools = await call([agenticEntry]);
    await drain(
      (tools as Record<string, { execute: (i: unknown, o: unknown) => AsyncGenerator<unknown> }>)
        .Context_Search.execute({}, {}),
    );
    expect(guardMock).not.toHaveBeenCalled();
  });

  // Fix round 2, Important 2.3: claim-check reads the retrieval tool's
  // `output.result`, which an offloaded output does not have — so this
  // exemption is load-bearing for a feature in another directory. Removing
  // the id to save context would turn claim checks off on exactly the large
  // turns they were built for, with every gate green and no log line. This
  // assertion is the loud failure that replaces that silence; see
  // src/exulu/claim-check/finish-metadata.ts.
  it("still exempts agentic_context_search, which claim-check depends on", () => {
    expect(OUTPUT_OFFLOAD_EXEMPT_TOOL_IDS.has("agentic_context_search")).toBe(true);
  });

  it("other tools still pass through guardToolOutput", async () => {
    const tools = await call([emailEntry]);
    await drain(
      (tools as Record<string, { execute: (i: unknown, o: unknown) => AsyncGenerator<unknown> }>)
        .Email.execute({}, {}),
    );
    expect(guardMock).toHaveBeenCalledTimes(1);
  });
});

describe("document tool registration", () => {
  it("registers parse_document and view_document_page factories with session context", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createParseDocumentTool } = require("./parse-document-tool") as { createParseDocumentTool: jest.Mock };
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createViewDocumentPageTool } = require("./view-document-page-tool") as { createViewDocumentPageTool: jest.Mock };
    createParseDocumentTool.mockClear();
    createViewDocumentPageTool.mockClear();
    await convertExuluToolsToAiSdkTools(
      [], [], [], [], [], undefined,
      { id: 7 } as never,           // user
      { fileUploads: { s3Bucket: "b" } } as never, // exuluConfig
      "session-1",                  // sessionID
    );
    expect(createParseDocumentTool).toHaveBeenCalledWith({
      sessionID: "session-1",
      user: { id: 7 },
      exuluConfig: { fileUploads: { s3Bucket: "b" } },
      projectId: null,
      turnProject: { current: null },
    });
    expect(createViewDocumentPageTool).toHaveBeenCalledWith({
      sessionID: "session-1",
      user: { id: 7 },
      exuluConfig: { fileUploads: { s3Bucket: "b" } },
      projectId: null,
      turnProject: { current: null },
    });
  });
});

describe("document tools get the access-checked project", () => {
  it("passes the resolved id, not the raw session project, and resolves once", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createParseDocumentTool } = require("./parse-document-tool") as { createParseDocumentTool: jest.Mock };
    createParseDocumentTool.mockClear();
    (resolveSandboxProjectId as jest.Mock).mockReset();
    (resolveSandboxProjectId as jest.Mock).mockResolvedValue(null);
    await convertExuluToolsToAiSdkTools(
      [], [], [], [], [], undefined, { id: 7 } as never, { fileUploads: { s3Bucket: "b" } } as never,
      "session-1", undefined, "raw-project",
    );
    expect(createParseDocumentTool.mock.calls[0][0].projectId).toBeNull();

    createParseDocumentTool.mockClear();
    (resolveSandboxProjectId as jest.Mock).mockClear();
    // a caller that already resolved hands the result in: no second resolution
    await convertExuluToolsToAiSdkTools(
      [], [], [], [], [], undefined, { id: 7 } as never, { fileUploads: { s3Bucket: "b" } } as never,
      "session-1", undefined, "raw-project", undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, { id: "p-resolved", name: "Alpha" },
    );
    expect(createParseDocumentTool.mock.calls[0][0].projectId).toBe("p-resolved");
    expect(resolveSandboxProjectId).not.toHaveBeenCalled();
  });
});

describe("save_to_project registration", () => {
  const run = (resolved: unknown, user: unknown = { id: 7 }) =>
    convertExuluToolsToAiSdkTools(
      [], [], [], [], [], undefined, user as never, { fileUploads: { s3Bucket: "b" } } as never,
      "session-1", undefined, "raw-project", undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, resolved as never,
    );
  it("is registered, with approval, when the speaker can write to the project", async () => {
    const tools = await run({ id: "p1", name: "Alpha", speakerCanWrite: true });
    expect(Object.keys(tools)).toContain("save_to_project");
    const needs = (tools.save_to_project as any).needsApproval;
    expect(await needs({}, { toolCallId: "c1", messages: [] })).toBe(true);
  });
  it("is absent without a project, for a reader, and for a guest speaker", async () => {
    expect(Object.keys(await run(null))).not.toContain("save_to_project");
    expect(Object.keys(await run({ id: "p1", name: "Alpha", speakerCanWrite: false }))).not.toContain("save_to_project");
    expect(Object.keys(await run({ id: "p1", name: "Alpha", speakerCanWrite: true }, null))).not.toContain("save_to_project");
  });
});

describe("save_to_project approval", () => {
  const project = { id: "p1", name: "Alpha", speakerCanWrite: true };
  const build = (approved: string[]) =>
    convertExuluToolsToAiSdkTools(
      [], [], approved, [], [], undefined, { id: 7 } as never, { fileUploads: { s3Bucket: "b" } } as never,
      "session-1", undefined, "raw-project", undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, project as never,
    );
  const ask = async (tools: any, input: unknown, messages: unknown[] = []) =>
    tools.save_to_project.needsApproval(input, { toolCallId: "c1", messages });
  const answered = [
    { role: "assistant", content: [{ type: "tool-approval-request", approvalId: "a1", toolCallId: "c1" }] },
    { role: "tool", content: [{ type: "tool-approval-response", approvalId: "a1", approved: true }] },
  ];
  it("allowed for this chat: a plain save is not asked again, an overwrite always is", async () => {
    const tools = await build(["tool-save_to_project"]);
    expect(await ask(tools, { filename: "a.pdf" })).toBe(false);
    expect(await ask(tools, { filename: "a.pdf", overwrite: true })).toBe(true);
  });
  it("not allowed for the chat: every call is asked", async () => {
    const tools = await build([]);
    expect(await ask(tools, { filename: "a.pdf" })).toBe(true);
  });
  it("an already-answered overwrite call keeps needing approval so the SDK honours the answer", async () => {
    const tools = await build(["tool-save_to_project"]);
    expect(await ask(tools, { filename: "a.pdf", overwrite: true }, answered)).toBe(true);
    expect(await ask(tools, { filename: "a.pdf" }, answered)).toBe(true);
  });
});

describe("knowledge base write tool injection", () => {
  const kbContext = {
    id: "products",
    name: "Products",
    description: "Product catalog",
    fields: [{ name: "price", type: "number", required: true }],
    createItem: jest.fn(async () => ({ item: { id: "new-1" } })),
    updateItem: jest.fn(async () => ({ item: { id: "i1" } })),
    getItem: jest.fn(),
  } as never;

  const kbAgent = {
    id: "agent-1",
    name: "Agent",
    tools: [
      {
        id: "knowledge_base_editor",
        type: "function",
        config: [
          {
            name: "knowledge_bases",
            type: "json",
            variable: JSON.stringify({ products: { create: true, update: true } }),
          },
          { name: "skip_approval", type: "boolean", variable: "false" },
        ],
      },
    ],
  } as never;

  it("injects create/update tools for configured contexts", async () => {
    const tools = await convertExuluToolsToAiSdkTools(
      [],
      [],
      [],
      [],
      (kbAgent as any).tools,
      [kbContext],
      { id: 7 } as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      kbAgent,
    );
    expect(Object.keys(tools)).toEqual(
      expect.arrayContaining(["Create_Products_item", "Update_Products_item"]),
    );
  });

  it("injects nothing when the agent has no knowledge_base_editor entry", async () => {
    const tools = await convertExuluToolsToAiSdkTools(
      [],
      [],
      [],
      [],
      [],
      [kbContext],
      { id: 7 } as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { id: "agent-1", name: "Agent", tools: [] } as never,
    );
    expect(Object.keys(tools)).not.toEqual(expect.arrayContaining(["Create_Products_item"]));
  });

  it("respects per-message disabledTools for generated write tools", async () => {
    const tools = await convertExuluToolsToAiSdkTools(
      [],
      [],
      [],
      [],
      (kbAgent as any).tools,
      [kbContext],
      { id: 7 } as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      kbAgent,
      undefined,
      undefined,
      ["create_products_item"],
    );
    expect(Object.keys(tools)).not.toEqual(expect.arrayContaining(["Create_Products_item"]));
    expect(Object.keys(tools)).toEqual(expect.arrayContaining(["Update_Products_item"]));
  });
});

describe("memory tool registration", () => {
  const memoryContext = {
    id: "newton_memory_context", name: "Newton memory",
    fields: [{ name: "information", type: "text" }, { name: "type", type: "enum", enumValues: ["FACT"] }],
  } as never;
  const agent = { id: "a1", name: "Newton", memory: "newton_memory_context" } as never;
  const user = { id: 4, role: { id: "r1" } } as never;
  const callWith = (opts: { user?: unknown; agent?: unknown; contexts?: unknown[]; decisions?: Map<string, unknown> }) =>
    convertExuluToolsToAiSdkTools(
      [] as never, [], [], [], [],
      (opts.contexts ?? [memoryContext]) as never, opts.user as never, undefined, undefined, undefined,
      undefined, undefined, model, (opts.agent ?? agent) as never, undefined, undefined,
      undefined, undefined, opts.decisions as never,
    );

  it("registers remember/update/forget for a signed-in user on a valid memory base", async () => {
    const tools = await callWith({ user });
    expect(Object.keys(tools)).toEqual(expect.arrayContaining(["memory_remember", "memory_update", "memory_forget"]));
    expect((tools as any).memory_remember.needsApproval).toBe(true);
    expect(typeof (tools as any).memory_update.needsApproval).toBe("function");
  });

  it("registers nothing for guests (no user id) and for a context failing the contract", async () => {
    expect(Object.keys(await callWith({}))).toEqual([]);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const bad = { id: "newton_memory_context", name: "x", fields: [{ name: "body", type: "text" }] } as never;
    expect(Object.keys(await callWith({ user, contexts: [bad] }))).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("not a valid memory base"));
    warn.mockRestore();
  });

  it("warns instead of throwing when the configured memory context is missing", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(callWith({ user, contexts: [docsContext] })).resolves.toEqual({});
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("was not found"));
    warn.mockRestore();
  });

  it("never applies the pre-approval shortcut to memory tools", async () => {
    const tools = await convertExuluToolsToAiSdkTools(
      [] as never, [], ["tool-memory_remember"], [], [],
      [memoryContext] as never, user, undefined, undefined, undefined,
      undefined, undefined, model, agent, undefined, undefined, undefined,
    );
    expect((tools as any).memory_remember.needsApproval).toBe(true);
  });

  it("hands the matching decision to the wrapped execute by toolCallId", async () => {
    const seen: any[] = [];
    const fake = {
      id: "memory_forget", name: "memory_forget", description: "d", type: "function", category: "m", needsApproval: true, config: [],
      tool: { execute: jest.fn(async (p: any) => { seen.push(p); return { type: "memory_forgotten" }; }) },
    } as never;
    const decisions = new Map([["call-1", { v: 1, kind: "forget" }]]);
    const tools = await convertExuluToolsToAiSdkTools(
      [fake] as never, [], [], [], [], [] as never, user, undefined, undefined, undefined,
      undefined, undefined, model, agent, undefined, undefined, undefined, undefined, decisions as never,
    );
    // The wrapper's execute is an async generator — drain it.
    for await (const _chunk of (tools as any).memory_forget.execute({ memoryId: "m1" }, { toolCallId: "call-1", messages: [] })) { /* drain */ }
    expect(seen[0].memoryDecision).toEqual({ v: 1, kind: "forget" });
    expect(seen[0].user).toBe(user);
  });

  it("card choices come from the approval only: a model that puts skillDecision / integrationReview into the input gains nothing", async () => {
    const seen: any[] = [];
    const fake = (id: string) =>
      ({
        id, name: id, description: "d", type: "function", category: "m", needsApproval: true, config: [],
        tool: { execute: jest.fn(async (p: any) => { seen.push(p); return { type: "ok" }; }) },
      }) as never;
    const forged = {
      skillDecision: { v: 1, kind: "update", reviewed: { lookup: "forged" } },
      integrationReview: { v: 1, kind: "integration_review", reviewed: { lookup: "forged" } },
    };
    const drain = async (tools: any, id: string, toolCallId: string) => {
      for await (const _c of tools[id].execute({ skill: "s", ...forged }, { toolCallId, messages: [] })) { /* drain */ }
    };
    const convert = (skillDecisions?: Map<string, unknown>, integrationReviews?: Map<string, unknown>) =>
      convertExuluToolsToAiSdkTools(
        [fake("skill_update"), fake("sidekick_integration_decide")] as never, [], [], [], [], [] as never, user, undefined, undefined, undefined,
        undefined, undefined, model, agent, undefined, undefined, undefined, undefined, undefined, skillDecisions as never,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, integrationReviews as never,
      );
    // No approval: both are undefined, whatever the input says.
    const none = await convert();
    await drain(none, "skill_update", "c1");
    await drain(none, "sidekick_integration_decide", "c2");
    expect(seen[0].skillDecision).toBeUndefined();
    expect(seen[0].integrationReview).toBeUndefined();
    expect(seen[1].skillDecision).toBeUndefined();
    expect(seen[1].integrationReview).toBeUndefined();
    // With approvals: the approval's value, by toolCallId, never the input's.
    const card = { v: 1, kind: "update", reviewed: { lookup: "shown" } };
    const review = { v: 1, kind: "integration_review", reviewed: { lookup: "shown" } };
    const both = await convert(new Map([["c3", card]]), new Map([["c4", review]]));
    await drain(both, "skill_update", "c3");
    await drain(both, "sidekick_integration_decide", "c4");
    expect(seen[2].skillDecision).toEqual(card);
    expect(seen[2].integrationReview).toBeUndefined();
    expect(seen[3].integrationReview).toEqual(review);
    expect(seen[3].skillDecision).toBeUndefined();
  });
});

describe("project → session sandbox wiring", () => {
  const sandboxCall = (project: string | undefined, ownerId: number, user: unknown) =>
    convertExuluToolsToAiSdkTools(
      [] as never, [], [], [], [], [] as never, user as never, {} as never, "s1", undefined,
      project, undefined, model, { id: "a1", name: "A", sandbox_enabled: true } as never, undefined, undefined,
      ["agentic_context_search"], ownerId,
    );

  beforeEach(() => {
    (createSessionSandbox as jest.Mock).mockReset().mockResolvedValue({ tools: {}, sessionDir: "/tmp/x" });
    (resolveSandboxProjectId as jest.Mock).mockReset();
  });

  it("passes the project id the resolver granted for the session owner", async () => {
    (resolveSandboxProjectId as jest.Mock).mockResolvedValue("p1");
    const user = { id: 9, role: { id: "r1" } };
    await sandboxCall("p1", 3, user);
    expect((resolveSandboxProjectId as jest.Mock).mock.calls[0][0]).toEqual({ projectId: "p1", ownerId: 3, owner: user });
    expect((createSessionSandbox as jest.Mock).mock.calls[0][5]).toEqual({ projectId: "p1" });
  });

  it("passes null when the resolver denies (no access, gone, or failed)", async () => {
    (resolveSandboxProjectId as jest.Mock).mockResolvedValue(null);
    await sandboxCall("p1", 3, { id: 3 });
    expect((createSessionSandbox as jest.Mock).mock.calls[0][5]).toEqual({ projectId: null });
  });
});

describe("routine handle in the execute context", () => {
  const drainAll = async (gen: AsyncGenerator<unknown>) => {
    for await (const _ of gen) void _;
  };
  const toolEntry = () => {
    const execute = jest.fn(async (_inputs: Record<string, unknown>) => "ok");
    return {
      execute,
      entry: { id: "generate_offer_xml", name: "Offer", description: "d", type: "utility", category: "erp", config: [], tool: { execute } } as never,
    };
  };
  const convert = (entry: unknown, factory?: unknown) =>
    convertExuluToolsToAiSdkTools(
      [entry] as never, [], [], [], [], [] as never, undefined, undefined, undefined, undefined,
      undefined, undefined, model, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      factory as never,
    );

  it("passes routine, built for the executing tool's id, when the turn is part of a routine run", async () => {
    const handle = { id: "wf-1", name: "R", statuses: [], runs: { current: { id: "jr-1", status: null, update: jest.fn() } } };
    const factory = jest.fn(() => handle);
    const { execute, entry } = toolEntry();
    const tools = await convert(entry, factory);
    await drainAll((tools as Record<string, { execute: (i: unknown, o: unknown) => AsyncGenerator<unknown> }>).Offer.execute({}, {}));
    expect(factory).toHaveBeenCalledWith({ kind: "tool", id: "generate_offer_xml" });
    expect(execute.mock.calls[0][0].routine).toBe(handle);
  });

  it("passes routine: undefined outside a routine run", async () => {
    const { execute, entry } = toolEntry();
    const tools = await convert(entry);
    await drainAll((tools as Record<string, { execute: (i: unknown, o: unknown) => AsyncGenerator<unknown> }>).Offer.execute({}, {}));
    expect(execute.mock.calls[0][0].routine).toBeUndefined();
  });
});

describe("set_routine_status injection", () => {
  const handleWith = (statuses: unknown[]) => ({
    id: "wf-1", name: "R", statuses,
    runs: { current: { id: "jr-1", status: null, update: jest.fn(), updateWithResult: jest.fn() } },
  });
  const convert = (factory?: unknown, disabledTools?: string[]) =>
    convertExuluToolsToAiSdkTools(
      [] as never, [], [], [], [], [] as never, undefined, undefined, undefined, undefined,
      undefined, undefined, model, undefined, undefined, undefined, disabledTools, undefined, undefined, undefined,
      factory as never,
    );
  const hasStatusTool = (tools: Record<string, unknown>) => Object.keys(tools).some((name) => /set_routine_status/i.test(name));

  it("is offered in a routine run whose routine has statuses, built with the agent as actor", async () => {
    const factory = jest.fn(() => handleWith([{ key: "neu", label: "Neu" }]));
    expect(hasStatusTool(await convert(factory))).toBe(true);
    expect(factory).toHaveBeenCalledWith({ kind: "agent" });
  });

  it("is not offered outside a routine run, without statuses, or when disabled", async () => {
    expect(hasStatusTool(await convert(undefined))).toBe(false);
    expect(hasStatusTool(await convert(() => handleWith([])))).toBe(false);
    expect(hasStatusTool(await convert(() => handleWith([{ key: "neu", label: "Neu" }]), ["set_routine_status"]))).toBe(false);
  });
});

describe("interim reading status from a generator tool", () => {
  const guardMock = jest.requireMock("@SRC/exulu/tool-output-offload").guardToolOutput as jest.Mock;
  const auditMock = jest.requireMock("@SRC/exulu/audit/emit-tool-call").emitToolCallAudit as jest.Mock;
  const reading = (n: number) => ({ status: "reading", filename: "a.pdf", phase: "ocr", pagesDone: n, pagesTotal: 2 });
  const finalResult = { content: "text" };

  const run = async (execute: () => unknown) => {
    const entry = {
      id: "streamer", name: "Streamer", description: "d", type: "utility", category: "utilities", config: [],
      tool: { execute },
    } as never;
    const tools = (await call([entry])) as Record<string, { execute: (i: unknown, o: unknown) => AsyncGenerator<unknown> }>;
    const out: unknown[] = [];
    for await (const v of tools.Streamer.execute({}, { toolCallId: "c1" })) out.push(v);
    return out;
  };
  async function* streamed() {
    yield reading(1);
    yield reading(2);
    yield finalResult;
  }

  beforeEach(() => {
    guardMock.mockClear();
    auditMock.mockClear();
  });

  it("passes interim objects through untouched and yields the final value last", async () => {
    const out = await run(() => streamed());
    expect(out).toEqual([reading(1), reading(2), finalResult]);
  });

  it("treats generic progress objects as interim: passed through, never guarded, never the result", async () => {
    const step = (n: number) => ({ status: "progress", label: "Lines", done: n, total: 2 });
    async function* g() { yield step(1); yield finalResult; yield step(2); }
    const out = await run(() => g());
    expect(out.slice(0, 2)).toEqual([step(1), finalResult]);
    expect(out[out.length - 1]).toBe(finalResult);
    expect(guardMock).toHaveBeenCalledTimes(1);
    expect(guardMock.mock.calls[0][0]).toBe(finalResult);
    expect(auditMock.mock.calls[0][1].output).toBe(finalResult);
  });

  it("keeps the final value as the last yield even if the tool ends on an interim object", async () => {
    async function* trailing() { yield reading(1); yield finalResult; yield reading(2); }
    const out = await run(() => trailing());
    expect(out[out.length - 1]).toBe(finalResult);
    expect(guardMock).toHaveBeenCalledTimes(1);
    expect(guardMock.mock.calls[0][0]).toBe(finalResult);
  });

  it("treats a real output that merely has status 'reading' as a normal result", async () => {
    const real = { status: "reading" };
    async function* g() { yield real; }
    const out = await run(() => g());
    expect(out).toEqual([real]);
    expect(guardMock).toHaveBeenCalledTimes(1);
    expect(guardMock.mock.calls[0][0]).toBe(real);
    expect(auditMock.mock.calls[0][1].output).toBe(real);
  });

  it("guards and audits only the final value, once", async () => {
    guardMock.mockImplementationOnce(async () => ({ offloaded: true }));
    const out = await run(() => streamed());
    expect(guardMock).toHaveBeenCalledTimes(1);
    expect(guardMock.mock.calls[0][0]).toBe(finalResult);
    // The guarded replacement is the last yield, so it is what the SDK takes as the result.
    expect(out[out.length - 1]).toEqual({ offloaded: true });
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0][1].output).toEqual({ offloaded: true });
  });

  it("leaves a tool that returns a promise exactly as before", async () => {
    const out = await run(async () => finalResult);
    expect(out).toEqual([finalResult]);
    expect(guardMock).toHaveBeenCalledTimes(1);
  });

  it("leaves a generator that yields once exactly as before", async () => {
    async function* once() { yield finalResult; }
    const out = await run(() => once());
    expect(out).toEqual([finalResult]);
    expect(guardMock).toHaveBeenCalledTimes(1);
  });
});

describe("create_project registration", () => {
  const withEntry = [{ id: "create_project", type: "function", config: [] }];
  // The tool is offered only where access control is licensed (projects are private there).
  const LICENSE = process.env.EXULU_ENTERPRISE_LICENSE;
  beforeAll(() => {
    process.env.EXULU_ENTERPRISE_LICENSE = "EXULU_EE_test";
  });
  afterAll(() => {
    if (LICENSE === undefined) delete process.env.EXULU_ENTERPRISE_LICENSE;
    else process.env.EXULU_ENTERPRISE_LICENSE = LICENSE;
  });
  const run = (agent: unknown, owner: number | undefined = 7, routine?: unknown) =>
    convertExuluToolsToAiSdkTools(
      [], [], [], [], [], undefined, { id: 7 } as never, { fileUploads: { s3Bucket: "b" } } as never,
      "session-1", undefined, undefined, undefined, undefined, agent as never, undefined, undefined, undefined,
      owner, undefined, undefined, routine as never, null,
    );
  it("is in the tool set, with approval, when the agent opted in and the speaker owns a project-less session", async () => {
    const tools = await run({ id: "a1", tools: withEntry });
    expect(Object.keys(tools)).toContain("create_project");
    expect(await (tools.create_project as any).needsApproval({}, { toolCallId: "c1", messages: [] })).toBe(true);
  });
  it("a run session whose routine handle factory is gone (inRoutineRun, no factory) still has no create_project", async () => {
    const tools = await convertExuluToolsToAiSdkTools(
      [], [], [], [], [], undefined, { id: 7 } as never, { fileUploads: { s3Bucket: "b" } } as never,
      "session-1", undefined, undefined, undefined, undefined, { id: "a1", tools: withEntry } as never, undefined, undefined, undefined,
      7, undefined, undefined, undefined, null, true,
    );
    expect(Object.keys(tools)).not.toContain("create_project");
  });
  it("is absent without the opt-in entry, for a non-owner, and in a routine run", async () => {
    expect(Object.keys(await run({ id: "a1", tools: [] }))).not.toContain("create_project");
    expect(Object.keys(await run({ id: "a1" }))).not.toContain("create_project");
    expect(Object.keys(await run({ id: "a1", tools: withEntry }, 8))).not.toContain("create_project");
    expect(Object.keys(await run({ id: "a1", tools: withEntry }, 7, () => ({ statuses: [] })))).not.toContain("create_project");
  });
});

describe("saveSessionFile in the tool context", () => {
  const uploads = { s3endpoint: "e", s3key: "k", s3secret: "s", s3Bucket: "b" };
  const run = async (exuluConfig: unknown, sessionID: string | undefined) => {
    const execute = jest.fn(async () => "ok");
    const entry = {
      id: "custom_tool",
      name: "Custom",
      description: "d",
      type: "function",
      category: "custom",
      config: [],
      tool: { execute },
    } as never;
    const tools = await convertExuluToolsToAiSdkTools(
      [entry], [], [], [], [], undefined, { id: 7 } as never, exuluConfig as never, sessionID,
    );
    const gen = (tools as Record<string, { execute: (i: unknown, o: unknown) => AsyncGenerator<unknown> }>)
      .Custom.execute({}, {});
    for await (const _ of gen) { /* drain */ }
    return (execute.mock.calls[0] as unknown[])[0] as { saveSessionFile?: unknown };
  };

  it("is a function when the session has uploads configured", async () => {
    const ctx = await run({ fileUploads: uploads }, "session-1");
    expect(typeof ctx.saveSessionFile).toBe("function");
  });

  it("is undefined without a sessionID", async () => {
    const ctx = await run({ fileUploads: uploads }, undefined);
    expect(ctx.saveSessionFile).toBeUndefined();
  });
});

describe("run_skill_action registration", () => {
  const auditMock = jest.requireMock("@SRC/exulu/audit/emit-tool-call").emitToolCallAudit as jest.Mock;
  const createMock = createRunSkillActionTool as unknown as jest.Mock;
  const ACTIONS = `version: 1
actions:
  export:
    description: Writes the workbook.
    run: python3 export.py
    inputs:
      pitch:
        type: item
        context: docs
`;
  let root: string;
  let sessionDir: string;
  let pins: Map<string, PinnedSkillActions>;

  // What the sandbox pins when it downloads a skill (create-sandbox installSkill): the
  // declaration comes from the downloaded bytes, the session copy is only for the scripts.
  const skillFiles = async (name: string, files: Record<string, string>) => {
    const dir = pathJoin(sessionDir, "skills", name);
    await fsp.mkdir(dir, { recursive: true });
    for (const [file, content] of Object.entries(files)) await fsp.writeFile(pathJoin(dir, file), content);
    const bytes = files["actions.yaml"];
    pins.set(name, {
      skillId: name,
      name,
      version: undefined as never, // the skills below carry no current_version
      declaration: declarationFromBytes(bytes === undefined ? undefined : Buffer.from(bytes)),
    });
  };

  const agentWith = (extra: Record<string, unknown> = {}) =>
    ({ id: "a1", name: "A", sandbox_enabled: true, tools: [], ...extra }) as never;

  const convert = (opts: {
    agent?: unknown;
    currentTools?: unknown[];
    configs?: unknown[];
    disabledTools?: string[];
    skills?: string[];
    project?: string;
  } = {}) =>
    convertExuluToolsToAiSdkTools(
      (opts.currentTools ?? []) as never,
      (opts.skills ?? ["a"]).map((name) => ({ id: name, name })) as never,
      [], [],
      (opts.configs ?? []) as never,
      [docsContext, otherContext] as never,
      { id: 7 } as never,
      {} as never,
      "s1",
      undefined, opts.project, undefined, model,
      (opts.agent ?? agentWith()) as never,
      undefined, undefined,
      opts.disabledTools,
      7,
    ) as Promise<Record<string, any>>;

  beforeEach(async () => {
    root = await fsp.mkdtemp(pathJoin(os.tmpdir(), "convert-skill-actions-"));
    sessionDir = pathJoin(root, "session");
    await fsp.mkdir(pathJoin(sessionDir, "skills"), { recursive: true });
    pins = new Map();
    (createSessionSandbox as jest.Mock)
      .mockReset()
      .mockResolvedValue({ tools: {}, sessionDir, runCommand: jest.fn(), skillActions: pins });
    (resolveSandboxProjectId as jest.Mock).mockReset().mockResolvedValue(null);
    createMock.mockClear();
    auditMock.mockClear();
    factory.mockClear();
  });
  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it("no skill with actions → no run_skill_action tool", async () => {
    await skillFiles("a", { "SKILL.md": "---\nname: a\n---\n" });
    const tools = await convert();
    expect(tools.run_skill_action).toBeUndefined();
    expect(createMock).not.toHaveBeenCalled();
  });

  it("sandbox + a skill with actions → the tool is present and passes the audit loop", async () => {
    await skillFiles("a", { "actions.yaml": ACTIONS });
    const tools = await convert();
    expect(tools.run_skill_action).toBeDefined();
    expect(tools.run_skill_action.description).toContain("a / export —");
    const out: any[] = [];
    for await (const v of tools.run_skill_action.execute({ skill: "zzz", action: "export" }, { toolCallId: "c1" })) {
      out.push(v);
    }
    expect(out[out.length - 1].result).toContain("Available: a");
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0][1].tool.id).toBe("run_skill_action");
    expect(auditMock.mock.calls[0][1].input).toEqual({ skill: "zzz", action: "export" });
  });

  it("an actions.yaml present only in the session copy registers nothing", async () => {
    await skillFiles("a", { "SKILL.md": "---\nname: a\n---\n" });
    await fsp.writeFile(pathJoin(sessionDir, "skills", "a", "actions.yaml"), ACTIONS);
    const tools = await convert();
    expect(tools.run_skill_action).toBeUndefined();
    expect(createMock).not.toHaveBeenCalled();
  });

  it("a skill with a path-like name and no actions.yaml registers nothing", async () => {
    await skillFiles("a/b", { "SKILL.md": "---\nname: a/b\n---\n" });
    const tools = await convert({ skills: ["a/b"] });
    expect(tools.run_skill_action).toBeUndefined();
  });

  it("a broken actions.yaml alone still registers the tool, so the agent can report it", async () => {
    await skillFiles("a", { "actions.yaml": "version: 2\n" });
    const tools = await convert();
    expect(tools.run_skill_action.description).toContain('skill "a": actions.yaml ignored');
  });

  it("is absent when disabled for the turn or without a sandbox", async () => {
    await skillFiles("a", { "actions.yaml": ACTIONS });
    expect((await convert({ disabledTools: ["run_skill_action"] })).run_skill_action).toBeUndefined();
    expect((await convert({ agent: agentWith({ sandbox_enabled: false }) })).run_skill_action).toBeUndefined();
  });

  it("connected contexts: the editor's contexts only, when the agent has no search", async () => {
    await skillFiles("a", { "actions.yaml": ACTIONS });
    const editorTools = [
      {
        id: "knowledge_base_editor",
        type: "function",
        config: [{ name: "knowledge_bases", type: "json", variable: JSON.stringify({ docs: { update: true } }) }],
      },
    ];
    await convert({ agent: agentWith({ tools: editorTools }), configs: editorTools });
    expect([...createMock.mock.calls[0][0].connectedContextIds]).toEqual(["docs"]);
  });

  it("connected contexts: an editor context whose three read tools are disabled this turn does not count", async () => {
    await skillFiles("a", { "actions.yaml": ACTIONS });
    const editorTools = [
      {
        id: "knowledge_base_editor",
        type: "function",
        config: [{ name: "knowledge_bases", type: "json", variable: JSON.stringify({ docs: { update: true } }) }],
      },
    ];
    await convert({
      agent: agentWith({ tools: editorTools }),
      configs: editorTools,
      disabledTools: ["get_docs_item", "find_docs_items", "statistics_docs_items"],
    });
    expect([...createMock.mock.calls[0][0].connectedContextIds]).toEqual([]);
  });

  it("connected contexts: an editor context whose statistics tool is still enabled counts", async () => {
    await skillFiles("a", { "actions.yaml": ACTIONS });
    const editorTools = [
      {
        id: "knowledge_base_editor",
        type: "function",
        config: [{ name: "knowledge_bases", type: "json", variable: JSON.stringify({ docs: { update: true } }) }],
      },
    ];
    await convert({
      agent: agentWith({ tools: editorTools }),
      configs: editorTools,
      disabledTools: ["get_docs_item", "find_docs_items"],
    });
    expect([...createMock.mock.calls[0][0].connectedContextIds]).toEqual(["docs"]);
  });

  it("connected contexts: the agent's search minus disabled knowledge bases and memory", async () => {
    await skillFiles("a", { "actions.yaml": ACTIONS });
    const searchConfig = {
      id: "agentic_context_search",
      type: "context",
      config: [{ name: "knowledge_bases", type: "json", variable: JSON.stringify({ other: { enabled: false } }) }],
    };
    await convert({ currentTools: [agenticEntry], configs: [searchConfig] });
    expect([...createMock.mock.calls[0][0].connectedContextIds]).toEqual(["docs"]);

    createMock.mockClear();
    await convert({ currentTools: [agenticEntry], agent: agentWith({ memory: "docs" }) });
    expect([...createMock.mock.calls[0][0].connectedContextIds]).toEqual(["other"]);
  });

  it("connected contexts: the project's contexts when only the project search is built", async () => {
    await skillFiles("a", { "actions.yaml": ACTIONS });
    mockProjectRow(PROJECT_ROW); // items in "docs"
    await convert({ project: "p1" });
    expect([...createMock.mock.calls[0][0].connectedContextIds]).toEqual(["docs"]);
  });

  it("connected contexts: nothing from a search that is disabled for the turn", async () => {
    await skillFiles("a", { "actions.yaml": ACTIONS });
    await convert({ currentTools: [agenticEntry], disabledTools: ["agentic_context_search"] });
    expect([...createMock.mock.calls[0][0].connectedContextIds]).toEqual([]);
  });
});

describe("run_skill_action with request actions", () => {
  const createMock = createRunSkillActionTool as unknown as jest.Mock;
  const sendMock = sendRequestAction as unknown as jest.Mock;
  const headMock = headS3ObjectExact as unknown as jest.Mock;
  const getMock = getS3ObjectBytesWithInfo as unknown as jest.Mock;
  const loggerMock = getAuditLogger as unknown as jest.Mock;
  const REFUSED_HERE =
    "This action changes data in another system and cannot run here, because nobody can approve it.";
  const STORAGE = { fileUploads: { s3Bucket: "b", s3prefix: "pre/" } };

  const SKILL = { id: "id-hub", name: "hub", version: 2, request_approvals: { actions: {} } };
  const reqAction = (method: "GET" | "POST", changesData: boolean, description: string) => ({
    kind: "request" as const,
    description,
    // The same definitions yamlFor() stores, so the fresh read before a send matches the snapshot.
    request: {
      method,
      url: "https://api.example.com/v1/contacts",
      headers: {},
      query: {},
      ...(method === "POST" ? { body: { email: "{{input:email}}" } } : {}),
      changesData,
    },
    result: { maxChars: 8000 },
    timeoutSeconds: 30,
    inputs: { email: { type: "text" as const, required: true } },
  });
  const REQUEST_ACTIONS: LoadedRequestActions = {
    hub: {
      skill: SKILL,
      actions: { find: reqAction("GET", false, "Find a contact."), create: reqAction("POST", true, "Create a contact.") },
    },
  };
  const yamlFor = (findPath = "/v1/contacts") => `version: 1
actions:
  find:
    description: Find a contact.
    inputs:
      email: { type: text }
    request:
      method: GET
      url: https://api.example.com${findPath}
  create:
    description: Create a contact.
    inputs:
      email: { type: text }
    request:
      method: POST
      url: https://api.example.com/v1/contacts
      body:
        email: "{{input:email}}"
`;
  let stored: { bytes: Buffer; etag: string };
  let skillRow: Record<string, unknown> | undefined;

  const agentWith = (extra: Record<string, unknown> = {}) =>
    ({ id: "a1", name: "A", sandbox_enabled: false, tools: [], ...extra }) as never;

  const convert = (opts: {
    agent?: unknown;
    req?: unknown;
    user?: unknown;
    requestActions?: LoadedRequestActions;
    changingActions?: "ask" | "auto" | "refuse";
    inRoutineRun?: boolean;
    exuluConfig?: unknown;
    disabledTools?: string[];
    approvedTools?: string[];
  } = {}) =>
    convertExuluToolsToAiSdkTools(
      [] as never,
      [{ id: "id-hub", name: "hub", current_version: 2, request_approvals: { actions: {} } }] as never,
      opts.approvedTools ?? [],
      [],
      [] as never,
      [docsContext, otherContext] as never,
      ("user" in opts ? opts.user : { id: 7 }) as never,
      (opts.exuluConfig ?? STORAGE) as never,
      "s1",
      opts.req as never,
      undefined,
      undefined,
      model,
      (opts.agent ?? agentWith()) as never,
      undefined,
      undefined,
      opts.disabledTools,
      7,
      undefined,
      undefined,
      undefined,
      undefined,
      opts.inRoutineRun,
      undefined,
      undefined,
      opts.changingActions,
      opts.requestActions,
    ) as Promise<Record<string, any>>;

  const ask = (tool: any, input: unknown) => tool.needsApproval(input, { toolCallId: "c1", messages: [] });
  const drain = async (tool: any, input: unknown) => {
    const out: any[] = [];
    for await (const v of tool.execute(input, { toolCallId: "c1", messages: [] })) out.push(v);
    return out[out.length - 1];
  };
  const CREATE = { skill: "hub", action: "create", inputs: { email: "a@b.example" } };
  const FIND = { skill: "hub", action: "find", inputs: { email: "a@b.example" } };

  beforeEach(() => {
    __clearRequestDeclarationCache();
    (createSessionSandbox as jest.Mock).mockReset();
    (resolveSandboxProjectId as jest.Mock).mockReset().mockResolvedValue(null);
    createMock.mockClear();
    sendMock.mockReset().mockResolvedValue({ ok: true, status: 200, text: "{}", truncated: false });
    stored = { bytes: Buffer.from(yamlFor()), etag: '"e1"' };
    skillRow = { id: "id-hub", name: "hub", current_version: 2, request_approvals: { actions: { find: "fresh" } } };
    headMock.mockReset().mockImplementation(async () => ({ etag: stored.etag }));
    getMock.mockReset().mockImplementation(async () => stored);
    const builder: any = { where: () => builder, select: () => builder, first: async () => skillRow };
    (postgresClient as jest.Mock).mockResolvedValue({ db: { from: () => builder } });
    loggerMock.mockReset().mockReturnValue({ shouldAuditTool: () => true, failClosed: false, record: jest.fn() });
  });

  it("the tool exists for an agent with sandbox_enabled false and a skill with request actions", async () => {
    const tools = await convert({ requestActions: REQUEST_ACTIONS });
    expect(createSessionSandbox).not.toHaveBeenCalled();
    expect(tools.run_skill_action).toBeDefined();
    expect(tools.run_skill_action.description).toContain("hub / find — Find a contact.");
    expect(createMock.mock.calls[0][0].handle).toBeUndefined();
    expect(tools.readFile).toBeUndefined();
  });

  it("no tool when no attached skill has request actions and there is no sandbox", async () => {
    expect((await convert({ requestActions: {} })).run_skill_action).toBeUndefined();
    expect((await convert({ exuluConfig: {} })).run_skill_action).toBeUndefined();
  });

  it("the tool exists when the sandbox is required but cannot be created", async () => {
    (createSessionSandbox as jest.Mock).mockRejectedValue(new Error("no user namespaces"));
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const tools = await convert({ agent: agentWith({ sandbox_enabled: true }), requestActions: REQUEST_ACTIONS });
    spy.mockRestore();
    expect(tools.run_skill_action).toBeDefined();
    expect(createMock.mock.calls[0][0].handle).toBeUndefined();
  });

  it("is absent when disabled for the turn, and storage is then not read", async () => {
    const tools = await convert({ disabledTools: ["run_skill_action"] });
    expect(tools.run_skill_action).toBeUndefined();
    expect(headMock).not.toHaveBeenCalled();
  });

  it("reads the declarations from storage itself when the caller passes none", async () => {
    const tools = await convert();
    expect(headMock.mock.calls[0][0]).toBe("pre/skills/id-hub/v2/actions.yaml");
    expect(tools.run_skill_action.description).toContain("hub / find — Find a contact.");
  });

  it("nothing passed (eval runs, the non-stream API, channels, agent-as-tool): a changing action is refused and sends nothing", async () => {
    const tools = await convert({ requestActions: REQUEST_ACTIONS });
    expect(await ask(tools.run_skill_action, CREATE)).toBe(false);
    expect(await drain(tools.run_skill_action, CREATE)).toEqual({
      type: "skill_request_refused",
      reason: "no_approver",
      result: REFUSED_HERE,
    });
    expect(sendMock).not.toHaveBeenCalled();
    expect((await drain(tools.run_skill_action, FIND)).type).toBe("skill_request_result");
  });

  it("in a chat ('ask') a changing action always asks, even when the tool is allowed for this chat; a read-only one never does", async () => {
    const tools = await convert({ requestActions: REQUEST_ACTIONS, changingActions: "ask", approvedTools: ["tool-run_skill_action"] });
    expect(await ask(tools.run_skill_action, CREATE)).toBe(true);
    expect(await ask(tools.run_skill_action, FIND)).toBe(false);
  });

  it("'ask' on a guest request or without a user still refuses: nobody there can approve", async () => {
    for (const opts of [{ req: { headers: { "x-public-surface": "1" } } }, { user: undefined }]) {
      const tools = await convert({ requestActions: REQUEST_ACTIONS, changingActions: "ask", ...opts });
      expect(await ask(tools.run_skill_action, CREATE)).toBe(false);
      expect((await drain(tools.run_skill_action, CREATE)).type).toBe("skill_request_refused");
    }
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("in a routine with auto_approve_tools ('auto') a changing action runs without waiting; in one that respects approvals ('ask') the approval is requested", async () => {
    const auto = await convert({ requestActions: REQUEST_ACTIONS, inRoutineRun: true, changingActions: "auto" });
    expect(await ask(auto.run_skill_action, CREATE)).toBe(false);
    expect((await drain(auto.run_skill_action, CREATE)).type).toBe("skill_request_result");
    expect(sendMock).toHaveBeenCalledTimes(1);

    const respecting = await convert({ requestActions: REQUEST_ACTIONS, inRoutineRun: true, changingActions: "ask" });
    expect(await ask(respecting.run_skill_action, CREATE)).toBe(true);
  });

  it("each send uses the skill row as it is at that moment, and a definition changed since the turn loaded is not sent", async () => {
    const tools = await convert({ changingActions: "auto" }); // loads the turn's snapshot from storage
    await drain(tools.run_skill_action, FIND);
    expect(sendMock.mock.calls[0][0].skill).toEqual({ id: "id-hub", name: "hub", version: 2, request_approvals: { actions: { find: "fresh" } } });
    skillRow = { ...skillRow, request_approvals: { actions: {} } };
    await drain(tools.run_skill_action, FIND);
    expect(sendMock.mock.calls[1][0].skill.request_approvals).toEqual({ actions: {} });
    stored = { bytes: Buffer.from(yamlFor("/v2/contacts")), etag: '"e2"' };
    expect(await drain(tools.run_skill_action, FIND)).toEqual({
      type: "skill_request_refused",
      reason: "changed",
      result: "This action was changed while this conversation was running. Ask again in a new message.",
    });
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  it("sends with the database, the agent and an audit sink that records a skill request event", async () => {
    const record = jest.fn();
    loggerMock.mockReturnValue({ shouldAuditTool: (id: string) => id === "run_skill_action", failClosed: false, record });
    const tools = await convert({ requestActions: REQUEST_ACTIONS });
    await drain(tools.run_skill_action, FIND);
    const args = sendMock.mock.calls[0][0];
    expect(args.db).toBeDefined();
    expect(args.agent).toEqual({ id: "a1", name: "A" });
    expect(args.user).toEqual({ id: 7 });
    expect(args.inputs).toEqual({ email: "a@b.example" });
    args.audit({
      skill: { id: "id-hub", name: "hub", version: 2 },
      action: "find",
      method: "GET",
      host: "api.example.com",
      path: "/v1/contacts",
      httpStatus: 200,
      durationMs: 5,
      userId: 7,
      agentId: "a1",
    });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0].type).toBe(AUDIT_EVENT_TYPES.SKILL_REQUEST_SENT);
    expect(record.mock.calls[0][0].data.host).toBe("api.example.com");
  });

  it("no audit sink when tool calls of run_skill_action are not audited", async () => {
    loggerMock.mockReturnValue({ shouldAuditTool: () => false, failClosed: false, record: jest.fn() });
    const tools = await convert({ requestActions: REQUEST_ACTIONS });
    await drain(tools.run_skill_action, FIND);
    expect(sendMock.mock.calls[0][0].audit).toBeUndefined();
  });
});

describe("buildToolModelOutput", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { buildToolModelOutput } = require("./convert-exulu-tools-to-ai-sdk-tools");
  const search = {
    chunks: [{ chunk_content: "a", chunk_id: "c1", chunk_index: 0, rerank_score: 1 }],
    steps: [{ name: "s" }],
  };
  const authTool = {
    id: "agentic_context_search",
    authentication: { authType: "oauth", provider: "google" },
  } as any;
  const plainTool = { id: "agentic_context_search" } as any;
  const call = (tool: any, output: unknown) =>
    buildToolModelOutput(tool)({ toolCallId: "t", input: {}, output });

  it("auth plus a credentialRequest output gives the scrub text, never slimmed chunks", () => {
    const out = call(authTool, {
      credentialRequest: { provider: "moco", nonce: "n", submitUrl: "u" },
      result: JSON.stringify(search),
    });
    expect(out.type).toBe("text");
    expect(out.value).not.toContain("chunks");
    expect(out.value).not.toContain("submitUrl");
  });

  it("auth plus a normal search result gives slimmed chunks", () => {
    const out = call(authTool, { result: JSON.stringify(search) });
    expect(out.type).toBe("text");
    expect(JSON.parse(out.value)).toEqual({
      chunks: [{ chunk_content: "a", chunk_id: "c1", chunk_index: 0 }],
    });
  });

  it("non-auth plus a search result gives slimmed chunks", () => {
    const out = call(plainTool, { result: JSON.stringify(search) });
    expect(JSON.parse(out.value)).toEqual({
      chunks: [{ chunk_content: "a", chunk_id: "c1", chunk_index: 0 }],
    });
  });
});

describe("buildToolModelOutput savings callback", () => {
  const chunk = { chunk_content: "c", chunk_id: "1", chunk_index: 0, junk: "j".repeat(4000) };
  const arg = (toolCallId: string) => ({ toolCallId, input: {}, output: { result: JSON.stringify({ chunks: [chunk] }) } });
  const searchTool = { id: "agentic_context_search" } as never;

  it("reports the saved tokens with the tool call id, and converting the same result twice counts once", () => {
    const ledger = createTurnLedger();
    const out = buildToolModelOutput(searchTool, { onRetrievalSaved: (n, id) => ledger.addResident("slim_search_output", n, id) });
    out(arg("call-1"));
    out(arg("call-1")); // the SDK may convert the same result again within the turn
    out(arg("call-2"));
    ledger.onStep();
    const once = ledger.snapshot(false).saved.slim_search_output;
    const single = createTurnLedger();
    const out2 = buildToolModelOutput(searchTool, { onRetrievalSaved: (n, id) => single.addResident("slim_search_output", n, id) });
    out2(arg("call-1"));
    single.onStep();
    expect(once).toBe(2 * single.snapshot(false).saved.slim_search_output);
    expect(once).toBeGreaterThan(0);
  });

  it("a cap leaves out hits, tells the model, and counts once per tool call id", () => {
    const hits = Array.from({ length: 8 }, (_, i) => ({
      chunk_content: `h${i}`.padEnd(400, "x"), chunk_id: `c${i}`, chunk_index: i, rerank_score: 1 - i * 0.1,
    }));
    const a = (id: string) => ({ toolCallId: id, input: {}, output: { result: JSON.stringify({ chunks: hits }) } });
    const ledger = createTurnLedger();
    const out = buildToolModelOutput(searchTool, {
      onRetrievalCapped: (n, id) => ledger.addResident("search_result_cap", n, id),
      retrievalCapTokens: 300,
    });
    const first = out(a("call-1"));
    out(a("call-1"));
    ledger.onStep();
    const parsed = JSON.parse(first.value);
    expect(parsed.omitted_hits).toBeGreaterThan(0);
    expect(parsed.chunks.length + parsed.omitted_hits).toBe(8);
    const once = ledger.snapshot(false).saved.search_result_cap;
    expect(once).toBeGreaterThan(0);
    const single = createTurnLedger();
    const out2 = buildToolModelOutput(searchTool, {
      onRetrievalCapped: (n, id) => single.addResident("search_result_cap", n, id),
      retrievalCapTokens: 300,
    });
    out2(a("call-1"));
    single.onStep();
    expect(once).toBe(single.snapshot(false).saved.search_result_cap);
  });

  it("works without a callback", () => {
    expect(buildToolModelOutput(searchTool)(arg("c")).type).toBe("text");
  });
});

describe("tool config hydration leaves the agent's entries untouched", () => {
  // The Sidekick is a code agent: its tool entries live for the whole process,
  // so a hydrated (decrypted) key must never be written back onto them.
  it("hands the key to the tool but keeps it off the Sidekick's own config rows", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { buildSidekickAgent } = require("@EE/sidekick/agent") as typeof import("@EE/sidekick/agent");
    const agent = buildSidekickAgent({ sidekick: { internetSearchVariable: "PERPLEXITY_KEY" } } as never);
    (postgresClient as jest.Mock).mockResolvedValue({
      db: {
        from: (table: string) => ({
          where: (where: { name?: string }) => ({
            first: async () =>
              table === "variables" && where.name === "PERPLEXITY_KEY" ? { value: "secret-key", encrypted: false } : undefined,
          }),
        }),
      },
    });
    let seen: Record<string, unknown> | undefined;
    const searchEntry = {
      id: "internet_search",
      name: "Internet Search",
      description: "d",
      type: "web_search",
      category: "internet_search",
      config: [],
      tool: {
        execute: jest.fn(async (args: { toolVariablesConfig: Record<string, unknown> }) => {
          seen = args.toolVariablesConfig;
          return "ok";
        }),
      },
    };
    const tools = (await convertExuluToolsToAiSdkTools(
      [searchEntry] as never, [], [], [], agent.tools as never,
      [] as never, undefined, undefined, undefined, undefined,
      undefined, undefined, model, agent as never,
    )) as Record<string, { execute: (i: unknown, o: unknown) => AsyncGenerator<unknown> }>;
    const key = Object.keys(tools).find((k) => k.startsWith("Internet"))!;
    for await (const _chunk of tools[key]!.execute({ query: "q" }, { toolCallId: "c1", messages: [] })) {
      /* drain */
    }
    expect(seen?.api_key).toBe("secret-key");
    expect(seen?.provider).toBe("perplexity");
    for (const entry of agent.tools ?? []) {
      for (const row of entry.config) expect(row).not.toHaveProperty("value");
    }
  });
});
