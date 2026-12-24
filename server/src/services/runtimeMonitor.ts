import { constants, monitorEventLoopDelay, performance, type PerformanceNodeEntry, PerformanceObserver } from 'node:perf_hooks';
import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8';

export interface RuntimeSnapshot {
  eventLoop: {
    p99Ms: number;
    maxMs: number;
    utilization: number;
    timerDriftMs: number;
    processCpuMs: number;
  };
  memory: {
    rssMb: number;
    heapUsedMb: number;
    externalMb: number;
    arrayBuffersBytes: number;
    oldSpaceUsedBytes: number;
    heapLimitBytes: number;
    majorGcCount: number;
    afterMajorGc?: { heapUsedBytes: number; sampledAt: number };
  };
  sampledAt: number;
}

const SAMPLE_INTERVAL_MS = 5_000;
const WARN_DELAY_MS = 250;
let stopCurrent: (() => void) | null = null;
let snapshot: RuntimeSnapshot = {
  eventLoop: { p99Ms: 0, maxMs: 0, utilization: 0, timerDriftMs: 0, processCpuMs: 0 },
  memory: readMemory(0),
  sampledAt: Date.now(),
};

function mb(value: number): number {
  return Math.round(value / 1024 / 1024);
}

function readMemory(majorGcCount: number, afterMajorGc?: RuntimeSnapshot['memory']['afterMajorGc']) {
  const memory = process.memoryUsage();
  return {
    rssMb: mb(memory.rss),
    heapUsedMb: mb(memory.heapUsed),
    externalMb: mb(memory.external),
    arrayBuffersBytes: memory.arrayBuffers,
    oldSpaceUsedBytes: getHeapSpaceStatistics().find(space => space.space_name === 'old_space')?.space_used_size ?? 0,
    heapLimitBytes: getHeapStatistics().heap_size_limit,
    majorGcCount,
    afterMajorGc,
  };
}

export function getRuntimeSnapshot(): RuntimeSnapshot {
  return snapshot;
}

export function startRuntimeMonitor(): () => void {
  if (stopCurrent) return stopCurrent;
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let majorGcCount = 0;
  let afterMajorGc: RuntimeSnapshot['memory']['afterMajorGc'];
  const observer = new PerformanceObserver((list) => {
    const major = list.getEntries().filter(entry =>
      (entry as PerformanceNodeEntry).detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR,
    );
    if (!major.length) return;
    majorGcCount += major.length;
    afterMajorGc = { heapUsedBytes: getHeapStatistics().used_heap_size, sampledAt: Date.now() };
  });
  observer.observe({ entryTypes: ['gc'] });
  let previousUtilization = performance.eventLoopUtilization();
  let previousCpuUsage = process.cpuUsage();
  let expectedAt = Date.now() + SAMPLE_INTERVAL_MS;
  const timer = setInterval(() => {
    const now = Date.now();
    const utilization = performance.eventLoopUtilization(previousUtilization);
    previousUtilization = performance.eventLoopUtilization();
    const cpuUsage = process.cpuUsage(previousCpuUsage);
    previousCpuUsage = process.cpuUsage();
    snapshot = {
      eventLoop: {
        p99Ms: Math.round(histogram.percentile(99) / 1e6),
        maxMs: Math.round(histogram.max / 1e6),
        utilization: Number(utilization.utilization.toFixed(3)),
        timerDriftMs: Math.max(0, now - expectedAt),
        processCpuMs: Math.round((cpuUsage.user + cpuUsage.system) / 1000),
      },
      memory: readMemory(majorGcCount, afterMajorGc),
      sampledAt: now,
    };
    expectedAt = now + SAMPLE_INTERVAL_MS;
    histogram.reset();
    if (
      snapshot.eventLoop.maxMs >= WARN_DELAY_MS ||
      snapshot.eventLoop.timerDriftMs >= WARN_DELAY_MS
    ) {
      console.warn('[runtime:lag]', JSON.stringify(snapshot));
    }
  }, SAMPLE_INTERVAL_MS);
  timer.unref?.();
  stopCurrent = () => {
    clearInterval(timer);
    observer.disconnect();
    histogram.disable();
    stopCurrent = null;
  };
  return stopCurrent;
}
