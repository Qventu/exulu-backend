// The sequential rejudge loop: result lines written before both judging orders existed get the
// swapped-order verdict, appended to a sidecar file (the result file itself is never rewritten).
// The judge is injected; rejudge.ts wires the real gateway.
import fs from "node:fs";
import path from "node:path";
import type { Budget } from "./budget";
import type { Fixture } from "./fixture";
import { answerText } from "./fixture";
import { buildJudgeContext, buildJudgePrompt, parseVerdict, swapSides } from "./judge";
import {
    BudgetStop,
    GatewayBudgetExhausted,
    MAX_CONSECUTIVE_ERRORS,
    MissingCostError,
    createCaller,
    type CallerOptions,
    readResultLines,
    readSwappedFile,
    safeName,
    swappedFileFor,
    type Judge,
    type StopReason,
    type SwappedLine,
} from "./run-loop";

export type RejudgeInput = {
    resultsFile: string;
    answersDir: string;
    /** Every fixture a result line may refer to; looked up by id. */
    fixtures: Fixture[];
    budget: Budget;
    judge: Judge;
    judgeModel: string;
    usdEur: number;
    /** Progress output: ids and counts only, never fixture content. */
    log?: (line: string) => void;
    /** The pause before a timeout retry (default: a real 30 s wait). */
    sleep?: CallerOptions["sleep"];
};

export type RejudgeOutcome = { done: number; skipped: number; errors: number; stopped: StopReason };

/** The judged lines that still need a swapped verdict: none in the line, none in the sidecar. */
export function pendingRejudges(resultsFile: string) {
    const sidecar = readSwappedFile(swappedFileFor(resultsFile));
    return readResultLines(resultsFile).filter((l) => l.verdictSwapped === undefined && !sidecar.has(l.id));
}

export async function runRejudge(input: RejudgeInput): Promise<RejudgeOutcome> {
    const log = input.log ?? (() => undefined);
    const sidecarFile = swappedFileFor(input.resultsFile);
    const byId = new Map(input.fixtures.map((f) => [f.id, f]));
    const all = readResultLines(input.resultsFile);
    const pending = pendingRejudges(input.resultsFile);
    const call = createCaller(input.budget, input.usdEur, { sleep: input.sleep });
    let done = 0;
    let errors = 0;
    let consecutiveErrors = 0;
    const skipped = all.length - pending.length;

    for (const line of pending) {
        try {
            const fixture = byId.get(line.id);
            if (!fixture) throw new Error("No fixture with this id in the fixture folder.");
            const answersFile = path.join(input.answersDir, `${safeName(line.id)}.json`);
            if (!fs.existsSync(answersFile)) throw new Error("No stored answers for this fixture.");
            let answers: { baseline?: unknown; candidate?: unknown };
            try {
                answers = JSON.parse(fs.readFileSync(answersFile, "utf8"));
            } catch {
                // Not the parser's message: it can quote the file.
                throw new Error("The stored answers are unreadable.");
            }
            if (!answers || typeof answers.baseline !== "string" || typeof answers.candidate !== "string") throw new Error("The stored answers are incomplete.");

            const swapped = swapSides(line.sides);
            const prompt = buildJudgePrompt({
                context: buildJudgeContext(fixture.history),
                question: answerText(fixture.userMessage),
                a: answers[swapped.a] as string,
                b: answers[swapped.b] as string,
            });
            const judged = await call("judge", () => input.judge(prompt, input.judgeModel));
            const verdictSwapped = parseVerdict(judged.result.text, swapped);
            if (verdictSwapped === null) throw new Error("The judge reply was not A, B or TIE.");

            const entry: SwappedLine = { id: line.id, verdictSwapped, costEur: judged.costEur };
            fs.mkdirSync(path.dirname(sidecarFile), { recursive: true });
            fs.appendFileSync(sidecarFile, JSON.stringify(entry) + "\n");
            done += 1;
            consecutiveErrors = 0;
            log(`[rejudge] ${line.id}: ${verdictSwapped}`);
        } catch (error) {
            if (error instanceof BudgetStop) {
                log("[rejudge] stopping: the budget cannot cover the next call.");
                return { done, skipped, errors, stopped: "budget" };
            }
            if (error instanceof GatewayBudgetExhausted) {
                log(`[rejudge] stopping: ${error.message}`);
                return { done, skipped, errors, stopped: "gateway-budget" };
            }
            if (error instanceof MissingCostError) {
                log(`[rejudge] stopping: ${error.message}`);
                return { done, skipped, errors, stopped: "missing-cost" };
            }
            // Nothing is written for a failure: the line stays pending and the next run retries it.
            errors += 1;
            consecutiveErrors += 1;
            log(`[rejudge] ${line.id}: error (${(error instanceof Error ? error.message : String(error)).slice(0, 200)})`);
            if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                log(`[rejudge] stopping: ${MAX_CONSECUTIVE_ERRORS} errors in a row.`);
                return { done, skipped, errors, stopped: "errors" };
            }
        }
    }
    return { done, skipped, errors, stopped: "complete" };
}
