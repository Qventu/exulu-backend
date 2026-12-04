/**
 * Progress of reading one document into the store; delivered to every caller waiting on it.
 * "text" is reserved (not emitted today; the frontend handles it).
 */
export type ProgressFn = (p: {
  phase: "text" | "ocr" | "vision" | "storing";
  pagesDone: number;
  pagesTotal: number;
}) => void;

/**
 * Interim tool result shown in the chat while a document is read. Never model-facing:
 * the SDK marks every yielded value but the last as preliminary, and the convert
 * wrapper passes these through untouched (no guard, no audit).
 */
export type ReadingStatus = {
  status: "reading";
  filename: string;
  // "cached" and "text" are reserved: the backend does not emit them today, but the frontend
  // handles them and removing them from the contract would break it.
  phase: "cached" | "text" | "ocr" | "vision" | "storing";
  pagesDone: number;
  pagesTotal: number;
};

export function isInterimToolStatus(value: unknown): value is ReadingStatus {
  return (
    typeof value === "object" && value !== null && (value as { status?: unknown }).status === "reading"
  );
}

/**
 * Generic interim progress any tool may yield from a generator `execute` while it works. The chat shows it as a
 * progress bar on the tool card (a real bar with `done` and `total`, an indeterminate one without) with `label` as
 * the current step. Never model-facing and never the result: the last value that is not progress is the result.
 */
export type ToolProgress = {
  status: "progress";
  label?: string;
  done?: number;
  total?: number;
};

const TOOL_PROGRESS_KEYS = new Set(["status", "label", "done", "total"]);
const isCount = (v: unknown): boolean => v === undefined || (typeof v === "number" && Number.isFinite(v) && v >= 0);

/** Full-shape check: only these keys, so a real output that merely has `status: "progress"` plus data is a result. */
export function isToolProgress(value: unknown): value is ToolProgress {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.status !== "progress") return false;
  if (!Object.keys(v).every((k) => TOOL_PROGRESS_KEYS.has(k))) return false;
  return (v.label === undefined || typeof v.label === "string") && isCount(v.done) && isCount(v.total);
}

/** `yield toolProgress("Reading lines", 40, 217)` inside a generator `execute`. */
export function toolProgress(label?: string, done?: number, total?: number): ToolProgress {
  return {
    status: "progress",
    ...(label !== undefined ? { label } : {}),
    ...(done !== undefined ? { done } : {}),
    ...(total !== undefined ? { total } : {}),
  };
}

/**
 * At most one call per `ms`; the first call of each phase and a final one
 * (pagesDone === pagesTotal) always pass.
 */
export function throttleProgress(fn: ProgressFn, ms = 1000, now: () => number = Date.now): ProgressFn {
  let last: number | undefined;
  let lastPhase: string | undefined;
  return (p) => {
    const isFinal = p.pagesTotal > 0 && p.pagesDone === p.pagesTotal;
    const t = now();
    if (last !== undefined && p.phase === lastPhase && !isFinal && t - last < ms) return;
    last = t;
    lastPhase = p.phase;
    fn(p);
  };
}
