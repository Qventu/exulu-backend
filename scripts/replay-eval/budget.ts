// Spend cap shared by every replay run. The spent amount lives in a small JSON file in the
// fixture directory (outside every repository) and is re-read on each call, so separate runs
// and separate processes add up against the same cap.
import fs from "node:fs";
import path from "node:path";

export type Budget = {
    spentEur(): number;
    /** True when spending `estimateEur` more keeps the total at or under the cap. */
    canSpend(estimateEur: number): boolean;
    add(eur: number): void;
};

export function createBudget(file: string, capEur: number): Budget {
    const read = (): number => {
        if (!fs.existsSync(file)) return 0;
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { spentEur?: unknown };
        return typeof parsed.spentEur === "number" && Number.isFinite(parsed.spentEur) ? parsed.spentEur : 0;
    };
    return {
        spentEur: read,
        canSpend: (estimateEur) => read() + estimateEur <= capEur,
        add(eur) {
            if (!Number.isFinite(eur) || eur < 0) throw new Error(`Refusing to record a spend of ${eur}.`);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify({ spentEur: read() + eur }));
        },
    };
}
