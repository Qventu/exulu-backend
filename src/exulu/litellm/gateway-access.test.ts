import { checkGatewayAccess } from "./gateway-access";

const role = (inference: unknown) => ({ id: "r1", name: "dev", inference });
const human = (o = {}) => ({ id: 1, type: "user", super_admin: false, ...o }) as any;
const key = (o = {}) => ({ id: 2, type: "api", scope_mode: "admin", super_admin: false, ...o }) as any;

describe("checkGatewayAccess", () => {
  it("lets a super-admin person through without a role", () => {
    expect(checkGatewayAccess(human({ super_admin: true }))).toEqual({ allowed: true });
  });
  it("lets people and Platform keys through only with inference === true", () => {
    expect(checkGatewayAccess(human({ role: role(true) }))).toEqual({ allowed: true });
    expect(checkGatewayAccess(key({ role: role(true) }))).toEqual({ allowed: true });
  });
  it.each([null, undefined, false, "true", "write", 1])("refuses inference = %p", (v) => {
    expect(checkGatewayAccess(human({ role: role(v) }))).toMatchObject({ allowed: false, code: 403 });
    expect(checkGatewayAccess(key({ role: role(v) }))).toMatchObject({ allowed: false, code: 403 });
  });
  it("refuses an identity without a role, or with a bare role id", () => {
    expect(checkGatewayAccess(human())).toMatchObject({ allowed: false, code: 403 });
    expect(checkGatewayAccess(key({ role: "deleted-role-id" }))).toMatchObject({ allowed: false, code: 403 });
  });
  it("refuses an Agents key even when a role with inference is stored on it", () => {
    expect(checkGatewayAccess(key({ scope_mode: "agents", agent_ids: ["a1"], role: role(true) })))
      .toEqual({
        allowed: false,
        code: 403,
        reason: "Agents-scoped API keys cannot use the model gateway.",
      });
  });
  it("uses the inference reason for a role without the right", () => {
    expect(checkGatewayAccess(human({ role: role(false) }))).toEqual({
      allowed: false,
      code: 403,
      reason: "Your role does not have the Inference right, which is required for the model gateway.",
    });
  });
  it("does not treat a key as super admin even if the flag slipped through", () => {
    expect(checkGatewayAccess(key({ super_admin: true }))).toMatchObject({ allowed: false });
  });
  it("is called in the /litellm route before the path allowlist, and the old shim re-enters that route", () => {
    const src = require("node:fs").readFileSync(require.resolve("../routes.ts"), "utf8");
    const route = src.slice(src.indexOf('app.use("/litellm/:project"'));
    expect(route.indexOf("checkGatewayAccess(")).toBeGreaterThan(-1);
    expect(route.indexOf("checkGatewayAccess(")).toBeLessThan(route.indexOf("isLiteLLMPassthroughPathAllowed("));
    expect(src).toMatch(/req\.url = `\/litellm\/\$\{encodeURIComponent\(req\.params\.project\)\}/);
  });
});
