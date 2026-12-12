import { observeMetric } from './metrics';
import { flushAssetRemovals } from './assetTasks';
import { archiveExpiredProgress } from './progressArchive';
import { expireLegacyCacheGenerations } from '../services/queryCache';
import { cleanupBankStages } from './bank';
import { cleanupSubmissionAssets } from './submissionAssets';
import { startLeasedWorker } from '../rooms/kernel/lease';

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

function startLeasedMaintenanceWorker(name: string, interval: number, action: () => Promise<unknown>): () => Promise<void> {
  return startLeasedWorker(`location-${name}`, interval, async () => {
    const start = performance.now();
    try {
      await action();
    } finally {
      observeMetric(`worker.${name}`, performance.now() - start);
    }
  });
}

/**
 * Housekeeping not tied to room deadlines. Shared DB/storage sweeps run under
 * cluster-wide Redis leases (falling back to local execution without Redis),
 * while `cache-metadata` runs per-instance to clean local in-process Maps.
 * Result settlement is woken through the room kernel with a leased 30 s sweep.
 */
export function startMaintenanceWorkers(): () => Promise<void> {
  const stops = [
    startLeasedMaintenanceWorker('asset-removals', 10000, flushAssetRemovals),
    startLeasedMaintenanceWorker('submission-assets', 60000, cleanupSubmissionAssets),
    startLeasedMaintenanceWorker('progress-archive', 60000, archiveExpiredProgress),
    startWorker('cache-metadata', 60000, expireLegacyCacheGenerations),
    startLeasedMaintenanceWorker('bank-stages', 60000, cleanupBankStages),
  ];
  return async () => { await Promise.all(stops.map(stop => stop())); };
}
