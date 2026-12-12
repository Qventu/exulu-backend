// Spend cap shared by every replay run. The spent amount lives in a small JSON file in the
// fixture directory (outside every repository) and is re-read on each call, so separate runs
// and separate processes add up against the same cap. Writes are atomic (temp file + rename).
// Callers book an estimate BEFORE a call and reconcile it to the real cost afterwards, so a
// crash, a timeout or an unreadable cost header can never leave billed spend unrecorded.
import fs from "node:fs";
import path from "node:path";

export type Budget = {
    spentEur(): number;
    /** True when spending `estimateEur` more keeps the total at or under the cap. */
    canSpend(estimateEur: number): boolean;
    add(eur: number): void;
    /** Replace a booked estimate by the actual cost (the difference may be negative). */
    reconcile(reservedEur: number, actualEur: number): void;
};

export function createBudget(file: string, capEur: number): Budget {
    const read = (): number => {
        if (!fs.existsSync(file)) return 0;
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { spentEur?: unknown } | null;
        if (!parsed || typeof parsed !== "object" || typeof parsed.spentEur !== "number" || !Number.isFinite(parsed.spentEur) || parsed.spentEur < 0) {
            throw new Error(`Budget file ${file} is not of the form {"spentEur": <number >= 0>}: refusing to treat it as zero spend.`);
        }
        return parsed.spentEur;
    };
    const write = (spentEur: number) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ spentEur }));
        fs.renameSync(tmp, file);
    };
    return {
        spentEur: read,
        canSpend: (estimateEur) => read() + estimateEur <= capEur,
        add(eur) {
            if (!Number.isFinite(eur) || eur < 0) throw new Error(`Refusing to record a spend of ${eur}.`);
            write(read() + eur);
        },
        reconcile(reservedEur, actualEur) {
            if (![reservedEur, actualEur].every((v) => Number.isFinite(v) && v >= 0)) throw new Error("Refusing to reconcile a negative or non-finite amount.");
            write(Math.max(0, read() - reservedEur + actualEur));
        },
    };
}
