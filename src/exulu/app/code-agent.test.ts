import type { ExuluAgent } from "@EXULU_TYPES/models/agent";
import { SIDEKICK_AGENT_ID } from "@EE/sidekick/access";

import { resolveCodeAgent } from "./code-agent";

const agent = (id: string, extra: Partial<ExuluAgent> = {}) => ({ id, name: id, ...extra }) as unknown as ExuluAgent;

describe("resolveCodeAgent", () => {
  it("returns the shared object of another code agent, with public RBAC defaults", async () => {
    const other = agent("other");
    const build = jest.fn();
    const found = await resolveCodeAgent([other], "other", build);
    expect(found).toBe(other);
    expect(found?.RBAC).toEqual({ type: "public", users: [], roles: [] });
    expect(found?.rights_mode).toBe("public");
    expect(found?.source).toBe("code");
    expect(build).not.toHaveBeenCalled();
  });

  it("builds the Sidekick on every lookup instead of returning the shared object", async () => {
    const shared = agent(SIDEKICK_AGENT_ID);
    const build = jest.fn(async () => agent(SIDEKICK_AGENT_ID, { description: "fresh" }));
    const a = await resolveCodeAgent([shared], SIDEKICK_AGENT_ID, build);
    const b = await resolveCodeAgent([shared], SIDEKICK_AGENT_ID, build);
    expect(build).toHaveBeenCalledTimes(2);
    expect(a).not.toBe(shared);
    expect(a).not.toBe(b);
    expect(a?.description).toBe("fresh");
    expect(a?.RBAC).toEqual({ type: "public", users: [], roles: [] });
    expect(a?.rights_mode).toBe("public");
  });

  it("finds the Sidekick by an upper-case id, and only the Sidekick", async () => {
    const build = jest.fn(async () => agent(SIDEKICK_AGENT_ID));
    expect(await resolveCodeAgent([agent(SIDEKICK_AGENT_ID)], SIDEKICK_AGENT_ID.toUpperCase(), build)).toBeDefined();
    expect(await resolveCodeAgent([agent("abc-def")], "ABC-DEF", build)).toBeUndefined();
  });

  it("returns undefined when the Sidekick is not registered (no licence)", async () => {
    const build = jest.fn();
    expect(await resolveCodeAgent([agent("other")], SIDEKICK_AGENT_ID, build)).toBeUndefined();
    expect(build).not.toHaveBeenCalled();
  });
});
