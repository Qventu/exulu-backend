import { buildSessionOptimizationInfo, getInstanceSetting, resolveOptimizationForAgent, saveInstanceSetting } from "./settings";
import { OPTIMIZATION_OFF } from "./resolve";
import { CAP_RANGE, TURNS_RANGE, DEFAULT_MEASURES } from "./measures";

const first = jest.fn();
const merge = jest.fn();
const insert = jest.fn(() => ({ onConflict: () => ({ merge }) }));
const licensed = jest.fn();

jest.mock("@SRC/postgres/client", () => ({
    postgresClient: async () => ({
        db: {
            from: () => ({
                where: () => ({ first }),
                insert: (...args: unknown[]) => (insert as any)(...args),
            }),
        },
    }),
}));
jest.mock("./licence", () => ({ sessionOptimizationLicensed: () => licensed() }));

beforeEach(() => {
    first.mockReset();
    merge.mockReset();
    insert.mockClear();
    licensed.mockReset();
    jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const savedValue = () => JSON.parse((insert.mock.calls[0] as any)[0].config_value);

describe("getInstanceSetting", () => {
    it("is neutral on an empty table", async () => {
        first.mockResolvedValue(undefined);
        expect(await getInstanceSetting()).toEqual({ enabled: false, measures: {} });
    });

    it("is neutral on unparseable stored JSON", async () => {
        first.mockResolvedValue({ config_value: "{not json" });
        expect(await getInstanceSetting()).toEqual({ enabled: false, measures: {} });
    });

    it("is neutral rather than throwing when the read fails", async () => {
        first.mockRejectedValue(new Error("connection terminated"));
        expect(await getInstanceSetting()).toEqual({ enabled: false, measures: {} });
    });

    it("parses raw JSON text and already-parsed objects", async () => {
        first.mockResolvedValue({ config_value: '{"enabled":true,"measures":{"dedupe_search_hits":false}}' });
        expect(await getInstanceSetting()).toEqual({ enabled: true, measures: { dedupe_search_hits: false } });
        first.mockResolvedValue({ config_value: { enabled: true, measures: {} } });
        expect((await getInstanceSetting()).enabled).toBe(true);
    });
});

describe("saveInstanceSetting", () => {
    it("keeps stored measures when only enabled is saved", async () => {
        first.mockResolvedValue({
            config_value: { enabled: false, measures: { search_result_cap_tokens: 30000 } },
        });
        const result = await saveInstanceSetting({ enabled: true });
        expect(result).toEqual({ enabled: true, measures: { search_result_cap_tokens: 30000 } });
        expect(savedValue()).toEqual(result);
        expect(merge).toHaveBeenCalledTimes(1);
    });

    it("merges measures key by key and keeps enabled when omitted", async () => {
        first.mockResolvedValue({
            config_value: { enabled: true, measures: { search_result_cap_tokens: 30000 } },
        });
        const result = await saveInstanceSetting({ measures: { dedupe_search_hits: false } });
        expect(result).toEqual({
            enabled: true,
            measures: { search_result_cap_tokens: 30000, dedupe_search_hits: false },
        });
    });

    it("saves onto an empty table", async () => {
        first.mockResolvedValue(undefined);
        expect(await saveInstanceSetting({ enabled: true })).toEqual({ enabled: true, measures: {} });
    });
});

describe("buildSessionOptimizationInfo", () => {
    it("reports licensed:false with stored values over the defaults", async () => {
        licensed.mockReturnValue(false);
        first.mockResolvedValue({
            config_value: { enabled: true, measures: { search_result_cap_tokens: 30000 } },
        });
        expect(await buildSessionOptimizationInfo()).toEqual({
            licensed: false,
            enabled: true,
            measures: { ...DEFAULT_MEASURES, search_result_cap_tokens: 30000 },
            capRange: CAP_RANGE,
            turnsRange: TURNS_RANGE,
        });
    });
});

describe("resolveOptimizationForAgent", () => {
    it("is off without reading the instance setting when unlicensed", async () => {
        licensed.mockReturnValue(false);
        first.mockResolvedValue({ config_value: { enabled: true, measures: {} } });
        expect(await resolveOptimizationForAgent({ session_optimization: { enabled: true } })).toBe(OPTIMIZATION_OFF);
        expect(first).not.toHaveBeenCalled();
    });

    it("reads the instance setting when licensed", async () => {
        licensed.mockReturnValue(true);
        first.mockResolvedValue({ config_value: { enabled: true, measures: {} } });
        const resolved = await resolveOptimizationForAgent({});
        expect(first).toHaveBeenCalledTimes(1);
        expect(resolved.enabled).toBe(true);
    });
});
