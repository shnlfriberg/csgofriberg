import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as redisModule from '../../src/redis';
import { cached, invalidateCached } from '../../src/services/queryCache';

describe('cache invalidation during loading', () => {
  it.each(['local', 'redis'])('%s never republishes an invalidated load or joins it after invalidation', async mode => {
    await redisModule.initRedis();
    const spy = mode === 'local' ? vi.spyOn(redisModule, 'redis').mockReturnValue(null) : null;
    try {
      const key = `race-${randomUUID()}`;
      let release!: (value: string) => void; let started!: () => void;
      const began = new Promise<void>(resolve => { started = resolve; });
      const old = cached(key, 60, () => { started(); return new Promise<string>(resolve => { release = resolve; }); });
      await began;
      await invalidateCached(key);
      expect(await cached(key, 60, async () => 'fresh')).toBe('fresh');
      release('stale'); expect(await old).toBe('stale');
      expect(await cached(key, 60, async () => 'wrong')).toBe('fresh');
    } finally { spy?.mockRestore(); }
  });

  it.each(['local', 'redis'])('%s serves stale values immediately while refreshing in background with staleSeconds', async mode => {
    await redisModule.initRedis();
    const spy = mode === 'local' ? vi.spyOn(redisModule, 'redis').mockReturnValue(null) : null;
    try {
      const key = `swr-${randomUUID()}`;
      let loads = 0;
      const first = await cached(key, 1, async () => {
        loads += 1;
        return `v${loads}`;
      }, { staleSeconds: 30, localTtlMs: 0 });
      expect(first).toBe('v1');
      expect(loads).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, 1100));

      let releaseRefresh!: (value: string) => void;
      const refreshDone = new Promise<void>((resolve) => {
        const prev = releaseRefresh;
        void prev;
        releaseRefresh = () => resolve();
      });
      // Stale hit returns immediately without waiting for loader, and triggers one background refresh.
      const stale = await cached(key, 60, async () => {
        loads += 1;
        const next = `v${loads}`;
        setTimeout(() => releaseRefresh(next), 10);
        return next;
      }, { staleSeconds: 30, localTtlMs: 0 });
      expect(stale).toBe('v1');
      await refreshDone;
      await new Promise((resolve) => setTimeout(resolve, 50));

      const refreshed = await cached(key, 60, async () => 'should-not-run', { staleSeconds: 30, localTtlMs: 0 });
      expect(refreshed).toBe('v2');
      expect(loads).toBe(2);

      await invalidateCached(key);
      const afterInvalidate = await cached(key, 60, async () => 'v3', { staleSeconds: 30, localTtlMs: 0 });
      expect(afterInvalidate).toBe('v3');
    } finally { spy?.mockRestore(); }
  });
});
