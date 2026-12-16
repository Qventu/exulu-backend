# Automatic semantic maps

Exulu maintains a 3D map for each active knowledge base or memory pool after its chunks change. The first map becomes eligible at 20 embedded chunks belonging to unarchived items. Smaller pools still have an interactive brain with illustrative positions.

## What triggers an update

The SDK and GraphQL mutations signal the affected context after chunk inserts, replacements and deletes. Both inline and queued embedding use the same write path. Archiving or restoring items also changes which vectors are eligible. Writing coordinates during a fit never triggers another fit.

Exulu combines updates to the same context until five seconds have passed since its last event. A write during a running fit schedules a follow-up. There is no startup scan or periodic check. Existing data waits for the next event. Changes made directly in SQL bypass these hooks. Use [the manual fitting script](../scripts/fit-context-projection.ts) for an explicit rebuild.

An update checks only the affected context. A fit uses up to 2,000 existing vectors for PCA and UMAP. It saves the layout, a transform for future vectors and region information together. Subsequent embeddings receive coordinates during ingestion. The worker fills any gaps and recalculates the layout after 25% growth. An empty context loses its map. Changing the embedding model through Exulu invalidates the previous projection, including changes between models with the same vector width.

## Running the service

Use normal database initialization to create the projection tables and the coordinate columns on the chunks tables. The nullable `context_projections.population` column records the size of the corpus at fit time independently of the sample size. Older fits fall back to the stored sample size and the number of surviving chunks created by the fit date.

With BullMQ, the application sends only the job type and context ID to the built-in `context_projections` queue. Workers listening to all queues pick it up automatically. With a queue allowlist, include `context_projections` on at least one worker. Upgraded workers remove the old `maintain-projections` scheduler. Deployments without the projection queue use one-shot, in-process callbacks. These pending callbacks do not survive a process restart.

A PostgreSQL advisory lock prevents overlapping fits for a context. The packaged backend uses a worker thread for the layout calculation. Failed updates roll back and get up to three attempts. An enqueue failure is logged and leaves the chunk write intact. After a missed event or exhausted retries, the next change checks the context again.

## Viewing a map

The viewer can open the full semantic map or use the brain to explore the latest 128 readable memories. The brain adjusts the projection to fit the brain surface. Its links use cosine similarity in the original embedding space. Automatic fits derive shared labels from public text only. If a region lacks a descriptive label, the brain uses an example from the viewer's visible memories. Check `contextProjectionStatus` for the fit date and coverage.

## Optional configuration

Defaults in the config passed to `ExuluApp.create` are equivalent to the following settings.

```ts
projections: {
  enabled: true,
  minChunks: 20,
  refitGrowth: 0.25,
  sample: 2_000,
}
```

Set `enabled` to `false` on all services to stop automatic maintenance. Existing fitted projections still place new vectors.
