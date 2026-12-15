import { parentPort, workerData } from "node:worker_threads";
import { computeLayout } from "../exulu/projection/fit";

// This entry receives vectors only. All database work stays in the parent.
if (parentPort) parentPort.postMessage(computeLayout(workerData));
