# Automatic semantic maps

Exulu maintains a 3D projection for active knowledge and memory contexts, including contexts created through the UI. The first map becomes eligible at 20 embedded chunks belonging to unarchived items. Smaller memory pools still have an interactive brain. Its positions are illustrative until the first map is available.

## Running the service

Use the normal database initialization for the version you deploy. The worker expects the projection tables and the coordinate columns on the chunks tables. The nullable `context_projections.population` column records the size of the corpus at fit time, independently of the sample size. Older fits fall back to the stored sample size and the number of surviving chunks created by the fit date.

When Exulu uses BullMQ workers, the built-in `context_projections` queue schedules one scan every five minutes. Workers that listen to all queues pick it up automatically. With an explicit queue allowlist, include `context_projections` on at least one worker. Deployments without the projection queue run the same scan on an unreferenced timer in the Express process. A per-context PostgreSQL advisory lock prevents overlapping fits. The packaged backend uses a worker thread for the layout calculation.

Each scan reads the current registry. A fit uses up to 2,000 existing vectors for PCA and UMAP. It persists the layout, a transform for future vectors and region information together. Subsequent embeddings receive coordinates during ingestion. Maintenance fills missing coordinates and recalculates the layout after 25% growth. Changing the embedding model through Exulu invalidates the old projection, including changes between models with the same vector width.

The viewer can open the full semantic map or use the brain to explore the latest 128 readable memories. The brain adjusts the projection to fit the brain surface. Its links still use cosine similarity in the original embedding space. Automatic fits derive shared labels from public text only. If a region lacks a descriptive label, the brain uses an example from the viewer's visible memories.

## Optional configuration

Defaults in the config passed to `ExuluApp.create` are equivalent to the following settings.

```ts
projections: {
  enabled: true,
  minChunks: 20,
  refitGrowth: 0.25,
  intervalMs: 300_000,
  sample: 2_000,
}
```

Set `enabled` to `false` on all services to stop automatic maintenance. Existing fitted projections still place new vectors. The manual fitting script remains available for an explicit rebuild. Check `contextProjectionStatus` for the fit date and coverage. Failed automatic fits roll back and retry on the next scan.
