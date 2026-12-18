import { __clearLiveToolsCache, liveTools } from "./live-list";
import type { Connector } from "./types";

const connector = { id: "c1", name: "crm", url: "https://mcp.example.com/mcp" } as Connector;
const client = (tools: any[]) => ({ listTools: jest.fn(async () => tools), callTool: jest.fn() });

beforeEach(() => __clearLiveToolsCache());

test("lists once per connector and person within ten minutes", async () => {
  const c = client([{ name: "a" }]);
  let t = 1_000;
  const base = { db: {}, connector, accessToken: "x", now: () => t, client: c as any };
  expect(await liveTools({ ...base, userId: 1 })).toEqual([{ name: "a" }]);
  t += 9 * 60 * 1000;
  await liveTools({ ...base, userId: 1 });
  expect(c.listTools).toHaveBeenCalledTimes(1);
  await liveTools({ ...base, userId: 2 });
  expect(c.listTools).toHaveBeenCalledTimes(2);
});

test("expires after ten minutes", async () => {
  const c = client([{ name: "a" }]);
  let t = 0;
  const base = { db: {}, connector, userId: 1, accessToken: "x", now: () => t, client: c as any };
  await liveTools(base);
  t = 10 * 60 * 1000 + 1;
  await liveTools(base);
  expect(c.listTools).toHaveBeenCalledTimes(2);
});

test("a failed listing is not cached", async () => {
  const c = { listTools: jest.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce([{ name: "a" }]), callTool: jest.fn() };
  const base = { db: {}, connector, userId: 1, accessToken: "x", client: c as any };
  await expect(liveTools(base)).rejects.toThrow("boom");
  expect(await liveTools(base)).toEqual([{ name: "a" }]);
});
