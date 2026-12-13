import { statSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { config } from '../../../../server/src/config';
import { projectRoot, serverRoot } from '../../../../server/src/paths';
import { HttpError } from '../../../../server/src/middleware/common';
import {
  factDecisions,
  openFactCatalogFile,
  type FactFilter,
  type ReviewRequest,
  type ReviewResult,
  type readPage,
} from './factCatalogWorker';

export { factDecisions, type FactFilter };

export function factCatalogPath(): string {
  const root = projectRoot;
  const configuredPath = config.storage.timelineFactCatalogPath;
  if (configuredPath) return path.resolve(root, configuredPath);
  const directory = path.join(root, 'output/hltv-news/pre-singapore-2026');
  const active = path.join(directory, 'active/facts.sqlite3');
  return statSync(active, { throwIfNoEntry: false })?.isFile() ? active : path.join(directory, 'facts.sqlite3');
}

export function openFactCatalog(filename = factCatalogPath()): DatabaseSync | null {
  return openFactCatalogFile(filename);
}

function factReviewPath(): string {
  return path.resolve(serverRoot, config.storage.timelineFactReviewPath);
}

const workerScriptPath = path.join(
  __dirname,
  __filename.endsWith('.ts') ? 'factCatalogWorker.ts' : 'factCatalogWorker.js',
);

const MAX_CATALOG_WORKERS = 2;
const MAX_CATALOG_WORKER_QUEUE = 64;
const CATALOG_WORKER_TIMEOUT_MS = 30_000;
let activeWorkers = 0;
const workerQueue: Array<() => void> = [];
function acquireWorker(): Promise<void> {
  if (activeWorkers < MAX_CATALOG_WORKERS) {
    activeWorkers++;
    return Promise.resolve();
  }
  if (workerQueue.length >= MAX_CATALOG_WORKER_QUEUE) {
    return Promise.reject(new HttpError(503, 'SERVICE_BUSY'));
  }
  return new Promise((resolve) => workerQueue.push(() => { activeWorkers++; resolve(); }));
}
function releaseWorker() {
  activeWorkers--;
  const next = workerQueue.shift();
  if (next) next();
}

async function runCatalogWorker<T>(request: { task: string; filter?: FactFilter; input?: ReviewRequest; actor?: string }): Promise<T> {
  await acquireWorker();
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const worker = new Worker(workerScriptPath, {
        workerData: { ...request, filename: factCatalogPath(), reviewFile: factReviewPath() },
        execArgv: workerScriptPath.endsWith('.ts') ? ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'] : [],
      });
      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cb();
      };
      const timer = setTimeout(() => {
        finish(() => {
          void worker.terminate().catch(() => undefined);
          reject(new HttpError(504, 'FACT_CATALOG_TIMEOUT'));
        });
      }, CATALOG_WORKER_TIMEOUT_MS);
      timer.unref?.();
      worker.once('message', (msg: T) => finish(() => resolve(msg)));
      worker.once('error', (err) => finish(() => reject(err)));
      worker.once('exit', (code) => {
        if (code !== 0) finish(() => reject(new Error('Fact catalog worker exited: ' + code)));
      });
    });
  } finally {
    releaseWorker();
  }
}

export function factCatalogPage(filter: FactFilter) {
  return runCatalogWorker<ReturnType<typeof readPage>>({ task: 'timeline-fact-page', filter });
}

export function setFactReview(input: ReviewRequest, actor: string) {
  return runCatalogWorker<ReviewResult>({ task: 'timeline-fact-review', input, actor });
}
