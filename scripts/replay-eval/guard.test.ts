import { readOnlyPgConfig, resolveFixtureDir } from "./guard";

const repo = "/Users/someone/projects/exulu/backend";
const fullEnv = {
    REPLAY_PG_HOST: "127.0.0.1",
    REPLAY_PG_PORT: "5433",
    REPLAY_PG_USER: "reader",
    REPLAY_PG_DATABASE: "exulu",
};

describe("resolveFixtureDir", () => {
    test("refuses when REPLAY_FIXTURE_DIR is unset", () => {
        expect(() => resolveFixtureDir({}, [repo])).toThrow(/REPLAY_FIXTURE_DIR/);
        expect(() => resolveFixtureDir({ REPLAY_FIXTURE_DIR: "  " }, [repo])).toThrow(/REPLAY_FIXTURE_DIR/);
    });

    test("refuses a directory inside a repo", () => {
        expect(() => resolveFixtureDir({ REPLAY_FIXTURE_DIR: repo + "/tmp/x" }, [repo])).toThrow(/outside/);
    });

    test("refuses the repo root itself and a path that resolves into it", () => {
        expect(() => resolveFixtureDir({ REPLAY_FIXTURE_DIR: repo }, [repo])).toThrow(/outside/);
        expect(() => resolveFixtureDir({ REPLAY_FIXTURE_DIR: repo + "/../backend/x" }, [repo])).toThrow(/outside/);
    });

    test("refuses a relative path", () => {
        expect(() => resolveFixtureDir({ REPLAY_FIXTURE_DIR: "fixtures" }, [repo])).toThrow(/absolute/);
    });

    test("accepts a directory outside every repo", () => {
        expect(resolveFixtureDir({ REPLAY_FIXTURE_DIR: "/tmp/replay" }, [repo])).toBe("/tmp/replay");
        // A sibling whose name merely starts with the repo's name is outside it.
        expect(resolveFixtureDir({ REPLAY_FIXTURE_DIR: repo + "-fixtures" }, [repo])).toBe(repo + "-fixtures");
    });
});

describe("readOnlyPgConfig", () => {
    test("pg config requires every REPLAY_PG_* and sets read-only", () => {
        expect(() => readOnlyPgConfig({ REPLAY_PG_HOST: "127.0.0.1" })).toThrow(/REPLAY_PG_PORT/);
        for (const key of Object.keys(fullEnv)) {
            const env: Record<string, string> = { ...fullEnv };
            delete env[key];
            expect(() => readOnlyPgConfig(env)).toThrow(new RegExp(key));
        }
        expect(readOnlyPgConfig(fullEnv).options).toContain("default_transaction_read_only=on");
    });

    test("sets a 60 s statement timeout and maps the fields", () => {
        const config = readOnlyPgConfig(fullEnv);
        expect(config.options).toContain("statement_timeout=60000");
        expect(config).toMatchObject({ host: "127.0.0.1", port: 5433, user: "reader", database: "exulu", password: "" });
    });

    test("an empty or absent password is allowed, a set one is passed on", () => {
        expect(readOnlyPgConfig({ ...fullEnv, REPLAY_PG_PASSWORD: "" }).password).toBe("");
        expect(readOnlyPgConfig({ ...fullEnv, REPLAY_PG_PASSWORD: "s3cret" }).password).toBe("s3cret");
    });

    test("refuses a port that is not a number", () => {
        expect(() => readOnlyPgConfig({ ...fullEnv, REPLAY_PG_PORT: "abc" })).toThrow(/REPLAY_PG_PORT/);
    });
});
