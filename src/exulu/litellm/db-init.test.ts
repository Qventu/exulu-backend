const mockSpawnSync = jest.fn();
const mockExistsSync = jest.fn();
const mockReaddirSync = jest.fn();
const mockQuery = jest.fn();
const mockCheckSafety = jest.fn();

jest.mock("node:child_process", () => ({
  spawnSync: (...args: any[]) => mockSpawnSync(...args),
}));
jest.mock("node:fs", () => ({
  ...jest.requireActual("node:fs"),
  existsSync: (p: string) => mockExistsSync(p),
  readdirSync: (p: string) => mockReaddirSync(p),
}));
jest.mock("pg", () => ({
  Client: jest.fn().mockImplementation(() => ({
    connect: jest.fn().mockResolvedValue(undefined),
    end: jest.fn().mockResolvedValue(undefined),
    query: (...args: any[]) => mockQuery(...args),
  })),
}));
jest.mock("./db-setup-check", () => ({
  checkLiteLLMDatabaseSafety: (...args: any[]) => mockCheckSafety(...args),
  readLiteLLMDatabaseUrl: () => "postgresql://u:p@db.internal:5432/litellm",
}));
jest.mock("./pre-push-migrations", () => ({
  applyPrePushMigrations: jest.fn().mockResolvedValue({ applied: [], failed: [] }),
}));

import { initLiteLLMDatabase, LiteLLMSchemaPushError } from "./db-init";

const isolated = {
  ok: true,
  reason: "isolated",
  litellmTarget: { host: "db.internal", port: "5432", database: "litellm" },
};

describe("initLiteLLMDatabase", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "log").mockImplementation(() => {});
    mockCheckSafety.mockReturnValue(isolated);
    // venv, prisma CLI and schema are all present.
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue(["python3.12"]);
    // No foreign tables in the target database.
    mockQuery.mockResolvedValue({ rows: [] });
  });
  afterEach(() => jest.restoreAllMocks());

  it("resolves when prisma db push succeeds", async () => {
    mockSpawnSync.mockReturnValue({ status: 0, stdout: "in sync", stderr: "" });

    await expect(initLiteLLMDatabase("/pkg")).resolves.toBeUndefined();

    expect(mockSpawnSync).toHaveBeenCalledWith(
      expect.stringContaining("prisma"),
      ["db", "push", "--skip-generate"],
      expect.anything(),
    );
  });

  it("throws when prisma db push is refused, so the proxy never starts on a stale schema", async () => {
    mockSpawnSync.mockReturnValue({
      status: 1,
      stdout: "",
      stderr: "Error: Use the --accept-data-loss flag to ignore the data loss warnings",
    });

    const run = initLiteLLMDatabase("/pkg");

    await expect(run).rejects.toBeInstanceOf(LiteLLMSchemaPushError);
    await expect(run).rejects.toThrow(/--accept-data-loss/);
  });

  it("throws when prisma cannot be launched", async () => {
    mockSpawnSync.mockReturnValue({ error: new Error("spawn EACCES"), status: null });

    await expect(initLiteLLMDatabase("/pkg")).rejects.toBeInstanceOf(LiteLLMSchemaPushError);
  });

  it("never passes --accept-data-loss", async () => {
    mockSpawnSync.mockReturnValue({ status: 0, stdout: "", stderr: "" });

    await initLiteLLMDatabase("/pkg");

    for (const call of mockSpawnSync.mock.calls) {
      expect(call[1]).not.toContain("--accept-data-loss");
    }
  });

  it("still only warns, without pushing, when LiteLLM shares Exulu's database", async () => {
    mockCheckSafety.mockReturnValue({
      ok: false,
      reason: "shared-with-exulu",
      exuluTarget: { host: "db.internal", port: "5432", database: "exulu" },
    });

    await expect(initLiteLLMDatabase("/pkg")).resolves.toBeUndefined();

    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it("does nothing when LiteLLM has no database configured", async () => {
    mockCheckSafety.mockReturnValue({ ok: true, reason: "no-litellm-db-mode" });

    await expect(initLiteLLMDatabase("/pkg")).resolves.toBeUndefined();

    expect(mockSpawnSync).not.toHaveBeenCalled();
  });
});
