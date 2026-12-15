import type { Knex } from "knex";
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { getChunksTableName, getTableName } from "../table-names";
import { sanitizeName } from "@SRC/utils/sanitize-name";
import { COMPONENTS, PROJECTION_VERSION } from "./constants";
import {
  backfillCoordinates,
  computeLayout,
  fitContextProjection,
  type LayoutInput,
  type LayoutResult,
} from "./fit";
import { readProjectionRow } from "./store";

export interface ProjectionOptions {
  enabled?: boolean;
  /** Number of active embedded chunks required before the first layout (default 20). */
  minChunks?: number;
  /** Fractional growth since the last fit (default 0.25). */
  refitGrowth?: number;
  /** Maintenance cadence in milliseconds (default five minutes). */
  intervalMs?: number;
  /** Upper bound on vectors used for the CPU-intensive fit (default 2000). */
  sample?: number;
}

export function projectionOptions(options: ProjectionOptions = {}) {
  const {
    enabled = true,
    minChunks = 20,
    refitGrowth = 0.25,
    intervalMs = 300_000,
    sample = 2000,
  } = options;
  if (
    !Number.isSafeInteger(minChunks) ||
    minChunks < 4 ||
    !Number.isSafeInteger(sample) ||
    sample < minChunks ||
    sample > 20_000 ||
    !Number.isFinite(refitGrowth) ||
    refitGrowth <= 0 ||
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 10_000 ||
    intervalMs > 2_147_483_647
  ) {
    throw new Error(
      "Invalid projection settings. Use 4 ≤ minChunks ≤ sample ≤ 20000, positive refitGrowth and an interval of at least 10 seconds.",
    );
  }
  return { enabled, minChunks, refitGrowth, intervalMs, sample };
}

async function backgroundLayout(input: LayoutInput): Promise<LayoutResult> {
  const entry = typeof __dirname === "string" && join(__dirname, "cli/projection-layout.js");
  // ts-jest and direct TS consumers don't run from the packaged dist directory.
  if (!entry || !existsSync(entry)) return computeLayout(input);
  return new Promise((resolve, reject) => {
    const thread = new Worker(entry, {
      workerData: input,
      transferList: input.vectors.map((v) => v.buffer as ArrayBuffer),
    });
    const timer = setTimeout(() => {
      void thread.terminate();
      reject(new Error("Projection layout exceeded 10 minutes"));
    }, 600_000);
    thread.once("message", resolve);
    thread.once("error", reject);
    thread.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Layout worker exited before sending coordinates (${code})`));
    });
  });
}

export function needsFit(total: number, baseline: number, options: Required<ProjectionOptions>) {
  return (
    total >= options.minChunks &&
    (baseline === 0 || total - baseline >= Math.ceil(baseline * options.refitGrowth))
  );
}

/** The transaction also fences concurrent scans, model changes and partial backfills.
 * Recheck under the lock: a retry can arrive after another replica finished fitting. */
export async function maintainProjection(
  db: Knex,
  contextId: string,
  options: ProjectionOptions = {},
) {
  const policy = projectionOptions(options);
  if (!policy.enabled) return "disabled";
  const context = sanitizeName(contextId);
  const chunks = getChunksTableName(contextId);
  const items = getTableName(contextId);
  return db.transaction(
    async (trx) => {
      const lock = await trx.raw(
        "SELECT pg_try_advisory_xact_lock(hashtextextended(?, 0)) AS acquired",
        ["exulu:map:" + context],
      );
      if (!lock.rows[0].acquired) return "busy";
      await trx.raw("SET LOCAL lock_timeout = '2s'");
      if (
        !(await trx.schema.hasTable(chunks)) ||
        !(await trx.schema.hasTable(items)) ||
        !(await trx.schema.hasTable("context_projections")) ||
        !(await trx.schema.hasColumn(chunks, "px"))
      )
        return "unavailable";
      const row = await trx("context_projections").where({ context }).first();
      const projection =
        Number(row?.version) === PROJECTION_VERSION ? readProjectionRow(row).projection : undefined;
      const counts = await trx(`${chunks} as ch`)
        .join(`${items} as i`, "i.id", "ch.source")
        .whereNotNull("ch.embedding")
        .whereRaw("i.archived IS NOT TRUE")
        .select(
          trx.raw(
            `count(*) AS total,
        count(*) FILTER (WHERE ch."createdAt" <= ?) AS previous,
        count(*) FILTER (WHERE ch.px IS NULL OR ch.py IS NULL OR ch.pz IS NULL) AS missing`,
            [projection?.fitted_at ?? null],
          ),
        )
        .first();
      // sample_size may be capped. Count pre-fit chunks as well to avoid
      // continually refitting a large, unchanged corpus.
      const baseline = projection
        ? Number(
            row.population ??
              Math.max(Number(counts.previous), Number(projection.sample_size ?? 0)),
          )
        : 0;
      const total = Number(counts.total);
      if (needsFit(total, baseline, policy)) {
        const result = await fitContextProjection({
          db: trx,
          contextId,
          sample: policy.sample,
          components: Math.min(COMPONENTS, policy.sample - 1, total - 1),
          calculate: backgroundLayout,
          publicLabelsOnly: true,
        });
        if (!result.fitted) {
          console.info("[EXULU] Skipped automatic projection", result.reason);
          return "skipped";
        }
        // During a rolling upgrade the worker can reach an older core schema.
        if (await trx.schema.hasColumn("context_projections", "population")) {
          await trx("context_projections").where({ context }).update({ population: total });
        }
        return "fitted";
      }
      if (projection && Number(counts.missing)) {
        await backfillCoordinates({ db: trx, contextId, projection, missingOnly: true });
        return "repaired";
      }
      return "unchanged";
    },
    { isolationLevel: "repeatable read" },
  );
}

type Target = { id: string; active?: boolean };
export async function maintainProjections(
  db: Knex,
  contexts: Target[],
  options?: ProjectionOptions,
) {
  const results: Record<string, number> = {};
  for (const ctx of [...contexts]) {
    if (ctx.active === false) continue;
    try {
      const result = await maintainProjection(db, ctx.id, options);
      results[result] = (results[result] ?? 0) + 1;
    } catch (error) {
      console.warn(`[EXULU] Projection for ${ctx.id} failed, will retry next scan`, error);
      results.failed = (results.failed ?? 0) + 1;
    }
  }
  return results;
}

/** Redis-free deployments run the same scan in the background. */
export function startProjectionTimer(scan: () => Promise<unknown>, intervalMs: number) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await scan();
    } catch (error) {
      console.warn("[EXULU] Projection maintenance failed", error);
    } finally {
      running = false;
    }
  };
  const initial = setTimeout(tick, 1000).unref();
  const interval = setInterval(tick, intervalMs).unref();
  return () => {
    clearTimeout(initial);
    clearInterval(interval);
  };
}
