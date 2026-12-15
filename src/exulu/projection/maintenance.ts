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
import { dropProjection, readProjectionRow } from "./store";

export interface ProjectionOptions {
  enabled?: boolean;
  /** Number of active embedded chunks required before the first layout (default 20). */
  minChunks?: number;
  /** Fractional growth since the last fit (default 0.25). */
  refitGrowth?: number;
  /** Upper bound on vectors used for the CPU-intensive fit (default 2000). */
  sample?: number;
}

export function projectionOptions(options: ProjectionOptions = {}) {
  const { enabled = true, minChunks = 20, refitGrowth = 0.25, sample = 2000 } = options;
  if (
    !Number.isSafeInteger(minChunks) ||
    minChunks < 4 ||
    !Number.isSafeInteger(sample) ||
    sample < minChunks ||
    sample > 20_000 ||
    !Number.isFinite(refitGrowth) ||
    refitGrowth <= 0
  ) {
    throw new Error(
      "Invalid projection settings. Use 4 ≤ minChunks ≤ sample ≤ 20000 and positive refitGrowth.",
    );
  }
  return { enabled, minChunks, refitGrowth, sample };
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

/** The transaction also fences concurrent fits, model changes and partial backfills.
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
      if (!total && row) {
        await dropProjection(trx, contextId);
        return "cleared";
      }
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

/** Never expand a missing or obsolete job target into a registry-wide scan. */
export async function runProjectionJob(
  db: Knex,
  contexts: readonly { id: string; active?: boolean }[],
  contextId: string | undefined,
  options?: ProjectionOptions,
) {
  if (!contextId || !contexts.some((ctx) => ctx.id === contextId && ctx.active !== false))
    return "skipped";
  const result = await maintainProjection(db, contextId, options);
  // A concurrent fit may have taken its snapshot before this write. Retry this event.
  if (result === "busy") throw new Error(`Projection for ${contextId} is busy`);
  return result;
}
