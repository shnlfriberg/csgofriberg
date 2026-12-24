import { rename, writeFile } from 'node:fs/promises';
import { getRuntimeSnapshot } from './runtimeMonitor';
import { trafficMetrics } from './trafficMetrics';
import type { ServerPresenceStats } from './presence';

type Pool = { numUsed(): number; numFree(): number; numPendingAcquires(): number };
type Presence = Pick<ServerPresenceStats, 'onlineUsers' | 'modes' | 'updatedAt'>;
export type CacheMetrics = {
  entries: number;
  bytes: number;
  builds: number;
  hits: number;
  coalesced: number;
  evictions: number;
  oversized: number;
};
type CacheSource = { id: string; cacheMetrics?: () => Record<string, CacheMetrics> };

export function gameSnapshot(pool: Pool, presence?: Presence, sources: readonly CacheSource[] = []) {
  const { http, websocket, matchmaking } = trafficMetrics();
  const { eventLoop, memory } = getRuntimeSnapshot();
  return {
    sampledAt: Date.now(),
    http: { routes: http.routes, bounds: http.latencyBucketUpperMs },
    websocket: {
      active: websocket.active,
      connections: websocket.connections,
      receivedBytes: websocket.receivedBytes,
      sentBytes: websocket.sentBytes,
      events: websocket.events,
      acknowledgements: websocket.acknowledgements,
    },
    matchmaking,
    pool: { used: pool.numUsed(), free: pool.numFree(), pending: pool.numPendingAcquires() },
    eventLoop: { p99Ms: eventLoop.p99Ms, utilization: eventLoop.utilization },
    heapUsedMb: memory.heapUsedMb,
    memory,
    caches: Object.fromEntries(sources.flatMap(source => source.cacheMetrics ? [[source.id, source.cacheMetrics()]] : [])),
    presence: presence && { onlineUsers: presence.onlineUsers, modes: presence.modes, updatedAt: presence.updatedAt },
  };
}

export function startGameMetrics(pool: Pool, readPresence: () => Promise<Presence>, file: string, sources?: readonly CacheSource[]) {
  let pending: Promise<void> | undefined;
  let reading = false;
  const samplePresence = async () => {
    if (reading) return;
    reading = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        readPresence().finally(() => { reading = false; }),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 3000); }),
      ]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  const publish = async () => {
    const presence = await samplePresence();
    const payload = JSON.stringify(gameSnapshot(pool, presence, sources));
    await writeFile(`${file}.tmp`, payload, { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  };
  const tick = () => {
    if (pending) return;
    pending = publish().catch(() => console.warn('[server:metrics-export-failed]'))
      .finally(() => { pending = undefined; });
  };
  tick();
  const timer = setInterval(tick, 30_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}
