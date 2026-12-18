jest.mock("@SRC/postgres/client", () => ({ postgresClient: jest.fn(async () => ({ db: { marker: "db" } })) }));

import type { User } from "@EXULU_TYPES/models/user";

import { createSidekickSettingsTools } from "./settings-tool";

const makeUser = (extra: Partial<User> = {}, variables?: "read" | "write"): User =>
  ({ id: 7, email: "a@example.com", role: { id: "r", name: "editor", agents: "write", ...(variables ? { variables } : {}) }, ...extra }) as User;
const superAdmin = makeUser({ super_admin: true });

const opts = { toolCallId: "call-1", messages: [] };

const stored = { webSearch: { provider: "tavily" as const, variable: "TAVILY_KEY" }, recommendedModel: "gemini-pro" };
const resolved = (over: Record<string, unknown> = {}) => ({
  webSearch: stored.webSearch,
  webSearchSource: "database" as const,
  recommendedModel: "gemini-pro",
  recommendedModelSource: "database" as const,
  ...over,
});

/** A GraphQL stub: variables by name, and the model catalog. */
const makeRun = (opts2: { variables?: string[]; catalog?: Array<{ model_name: string }> | "error" } = {}) =>
  jest.fn(async (_user: unknown, source: string, vars?: Record<string, any>) => {
    if (source.includes("variablesPagination")) {
      const wanted = vars?.filters?.[0]?.name?.eq;
      const items = (opts2.variables ?? []).filter((n) => n === wanted).map((name) => ({ id: "v1", name, value: "SECRET-VALUE", encrypted: true }));
      return { data: { variablesPagination: { items } } };
    }
    if (source.includes("litellmCatalog")) {
      if (opts2.catalog === "error") return { errors: [{ message: "LiteLLM is not configured." }] };
      return { data: { litellmCatalog: opts2.catalog ?? [] } };
    }
    return { errors: [{ message: "unexpected" }] };
  });

const build = (deps: Record<string, unknown> = {}) => {
  const save = jest.fn(async (patch: any) => patch);
  const load = jest.fn(async () => resolved());
  const run = makeRun({ variables: ["TAVILY_KEY"], catalog: [{ model_name: "gemini-pro" }, { model_name: "claude-sonnet" }] });
  const [read, set] = createSidekickSettingsTools({ user: superAdmin, run: run as any, load: load as any, save: save as any, ...deps });
  return { read, set, save, load, run };
};
const exec = (tool: any, input: unknown = {}) => tool.tool.execute(input, opts);

describe("sidekick_settings_read", () => {
  it("returns the resolved settings and whether this user can change them", async () => {
    const { read } = build();
    expect(read.id).toBe("sidekick_settings_read");
    expect(read.needsApproval).toBe(false);
    expect(await exec(read)).toEqual({
      type: "sidekick_settings",
      web_search: { provider: "tavily", variable: "TAVILY_KEY", source: "database" },
      recommended_model: { id: "gemini-pro", source: "database" },
      can_change: true,
      result: expect.any(String),
    });
  });

  it("returns null parts when nothing is set", async () => {
    const load = jest.fn(async () =>
      resolved({ webSearch: null, webSearchSource: "none", recommendedModel: null, recommendedModelSource: "none" }),
    );
    const { read } = build({ load });
    const out: any = await exec(read);
    expect(out.web_search).toBeNull();
    expect(out.recommended_model).toBeNull();
  });

  it("a user who is not a super admin reads the provider but not the variable name", async () => {
    const { read } = build({ user: makeUser() });
    const out: any = await exec(read);
    expect(out.can_change).toBe(false);
    expect(out.web_search).toEqual({ provider: "tavily", variable: "(hidden)", source: "database" });
    expect(JSON.stringify(out)).not.toContain("TAVILY_KEY");
  });

  it("shows the variable name to a user who may read variables", async () => {
    const { read } = build({ user: makeUser({}, "read") });
    const out: any = await exec(read);
    expect(out.can_change).toBe(false);
    expect(out.web_search.variable).toBe("TAVILY_KEY");
  });
});

describe("sidekick_settings_set", () => {
  const input = { web_search: { provider: "tavily", variable: "TAVILY_KEY" } };

  it("set by a user who is not a super admin answers sidekick_no_access and saves nothing, and needs no approval", async () => {
    for (const user of [makeUser(), makeUser({}, "write"), undefined]) {
      const { set, save, run } = build({ user });
      expect(await set.needsApprovalFn!(input, opts)).toBe(false);
      const out: any = await exec(set, input);
      expect(out).toEqual({
        type: "sidekick_no_access",
        result: "Only a super admin can change the Sidekick's settings. Ask a super admin to do this in their Sidekick chat.",
      });
      expect(save).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    }
  });

  it("set by a super admin always needs approval, before and after the call is answered", async () => {
    const { set } = build();
    expect(set.id).toBe("sidekick_settings_set");
    expect(set.needsApproval).toBe(true);
    expect(await set.needsApprovalFn!(input, opts)).toBe(true);
    const answered = [
      { role: "assistant", content: [{ type: "tool-approval-request", approvalId: "a", toolCallId: "call-1" }] },
      { role: "tool", content: [{ type: "tool-approval-response", approvalId: "a", approved: true }] },
    ];
    expect(await set.needsApprovalFn!(input, { toolCallId: "call-1", messages: answered })).toBe(true);
    expect(set.alwaysAskWhen).toBeUndefined();
  });

  it("set web search answers sidekick_error when the key lookup throws", async () => {
    const run = jest.fn(async () => {
      throw new Error("db down: SECRET-DETAIL");
    });
    const { set, save } = build({ run });
    const out: any = await exec(set, input);
    expect(out).toEqual({ type: "sidekick_error", result: "The stored keys could not be checked. Try again." });
    expect(JSON.stringify(out)).not.toContain("SECRET-DETAIL");
    expect(save).not.toHaveBeenCalled();
  });

  it("set web search refuses a variable that does not exist", async () => {
    const { set, save } = build({ run: makeRun({ variables: [] }) });
    const out: any = await exec(set, input);
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain('"TAVILY_KEY"');
    expect(out.result).toContain("sidekick_request_secret");
    expect(save).not.toHaveBeenCalled();
  });

  it("set refuses a model that is not in the instance's model list and names up to 10 valid ids", async () => {
    const catalog = Array.from({ length: 12 }, (_, i) => ({ model_name: `model-${i}` }));
    const { set, save } = build({ run: makeRun({ catalog }) });
    const out: any = await exec(set, { recommended_model: "nope" });
    expect(out.type).toBe("sidekick_error");
    expect(out.result).toContain("model-0");
    expect(out.result).toContain("model-9");
    expect(out.result).not.toContain("model-10");
    expect(save).not.toHaveBeenCalled();
  });

  it("accepts a model it cannot check when the instance has no model list", async () => {
    for (const catalog of ["error", []] as const) {
      const { set, save } = build({ run: makeRun({ catalog }) });
      const out: any = await exec(set, { recommended_model: "any-model" });
      expect(out.type).toBe("sidekick_changed");
      expect(out.result).toContain("could not be checked");
      expect(save).toHaveBeenCalledWith({ recommendedModel: "any-model" });
    }
  });

  it("set saves only the fields given", async () => {
    const { set, save } = build();
    const out: any = await exec(set, input);
    expect(save).toHaveBeenCalledWith({ webSearch: { provider: "tavily", variable: "TAVILY_KEY" } });
    expect(out).toEqual({
      type: "sidekick_changed",
      action: "updated",
      resource: { type: "sidekick_settings", id: "sidekick", label: "Sidekick" },
      changed: ["web_search"],
      result: `The Sidekick's settings were saved. Web search now uses Tavily with the key variable "TAVILY_KEY".`,
    });
    save.mockClear();
    const out2: any = await exec(set, { recommended_model: "claude-sonnet" });
    expect(save).toHaveBeenCalledWith({ recommendedModel: "claude-sonnet" });
    expect(out2.changed).toEqual(["recommended_model"]);
    expect(out2.result).toBe(
      "The Sidekick's settings were saved. The recommended model is now claude-sonnet; it applies to new Sidekick chats after a reload.",
    );
  });

  it("names the provider label for every provider", async () => {
    for (const [provider, label] of [["perplexity", "Perplexity"], ["brave", "Brave Search"]] as const) {
      const { set } = build({ run: makeRun({ variables: ["K_1"] }) });
      const out: any = await exec(set, { web_search: { provider, variable: "K_1" } });
      expect(out.result).toContain(`Web search now uses ${label} with`);
    }
  });

  it("null clears a field", async () => {
    const { set, save, run } = build();
    const out: any = await exec(set, { web_search: null, recommended_model: null });
    expect(save).toHaveBeenCalledWith({ webSearch: null, recommendedModel: null });
    expect(run).not.toHaveBeenCalled();
    expect(out.changed).toEqual(["web_search", "recommended_model"]);
    expect(out.result).toBe(
      "The Sidekick's settings were saved. Web search was reset to the instance default. The recommended model was reset to the instance default.",
    );
  });

  it("refuses a call that changes nothing", async () => {
    const { set, save } = build();
    const out: any = await exec(set, {});
    expect(out.type).toBe("sidekick_error");
    expect(save).not.toHaveBeenCalled();
  });

  it("the output never contains a variable's value", async () => {
    const { set, read } = build();
    const out = JSON.stringify([await exec(set, input), await exec(read)]);
    expect(out).not.toContain("SECRET-VALUE");
  });

  it("reports a failed save as sidekick_error without throwing", async () => {
    const { set } = build({ save: jest.fn(async () => { throw new Error("db down"); }) });
    const out: any = await exec(set, input);
    expect(out.type).toBe("sidekick_error");
  });
});
