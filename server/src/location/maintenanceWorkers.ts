import { observeMetric } from './metrics';
import { flushAssetRemovals } from './assetTasks';
import { archiveExpiredProgress } from './progressArchive';
import { expireLegacyCacheGenerations } from '../services/queryCache';
import { cleanupBankStages } from './bank';
import { cleanupSubmissionAssets } from './submissionAssets';

/** Independent, non-overlapping workers; shutdown drains the actual running jobs. */
export function startWorker(name: string, interval: number, action: () => Promise<unknown>): () => Promise<void> {
  let running: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (running) return;
    const start = performance.now();
    running = Promise.resolve().then(action).catch(error => {
      if (!(error instanceof Error && error.message === 'RESOURCE_BUSY')) console.error(`[location:${name}]`, error);
    }).finally(() => { observeMetric(`worker.${name}`, performance.now() - start); running = undefined; });
  }, interval);
  timer.unref();
  return async () => { clearInterval(timer); await running; };
}

/**
 * Per-instance housekeeping that is not tied to room deadlines. Result
 * settlement is no longer polled here every 500 ms: finished rooms wake the
 * outbox through the room kernel, with a leased 30 s sweep for retries.
 */
export function startMaintenanceWorkers(): () => Promise<void> {
  const stops = [
    startWorker('asset-removals', 10000, flushAssetRemovals),
    startWorker('submission-assets', 60000, cleanupSubmissionAssets),
    startWorker('progress-archive', 60000, archiveExpiredProgress),
    startWorker('cache-metadata', 60000, expireLegacyCacheGenerations),
    startWorker('bank-stages', 60000, cleanupBankStages),
  ];
  return async () => { await Promise.all(stops.map(stop => stop())); };
}
