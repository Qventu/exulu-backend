import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBudget } from "./budget";

let dir: string;
let file: string;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-budget-"));
    file = path.join(dir, "budget.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test("spend persists across instances and the cap is enforced", () => {
    const a = createBudget(file, 100);
    a.add(60);
    const b = createBudget(file, 100);
    expect(b.spentEur()).toBe(60);
    expect(b.canSpend(41)).toBe(false);
    expect(b.canSpend(40)).toBe(true);
});

test("a missing file means nothing spent, and a negative spend is refused", () => {
    const budget = createBudget(path.join(dir, "nested", "b.json"), 10);
    expect(budget.spentEur()).toBe(0);
    expect(() => budget.add(-1)).toThrow();
    budget.add(2.5);
    expect(budget.spentEur()).toBe(2.5);
});

test("a well-formed file of the wrong shape throws instead of reading as zero", () => {
    for (const body of ["{}", '{"spentEur":"5"}', "[]", "null", '{"spentEur":-1}']) {
        fs.writeFileSync(file, body);
        expect(() => createBudget(file, 10).spentEur()).toThrow(/Budget file/);
        expect(() => createBudget(file, 10).canSpend(1)).toThrow();
    }
});

test("writes go through a temp file that is renamed away", () => {
    const budget = createBudget(file, 10);
    budget.add(1);
    budget.add(1);
    expect(fs.readdirSync(dir)).toEqual(["budget.json"]);
});

test("reconcile swaps a reservation for the actual cost, up or down", () => {
    const budget = createBudget(file, 10);
    budget.add(0.5);
    budget.reconcile(0.5, 0.2);
    expect(budget.spentEur()).toBeCloseTo(0.2, 10);
    budget.add(0.5);
    budget.reconcile(0.5, 0.9);
    expect(budget.spentEur()).toBeCloseTo(1.1, 10);
});
