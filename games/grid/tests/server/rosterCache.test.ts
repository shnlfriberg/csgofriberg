import { describe, expect, it, vi } from 'vitest';
import { createRosterCache, type PreparedRoster } from '../../server/rosterCache';

const roster = (): PreparedRoster => ({
  rosterHash: 'snapshot',
  payload: 'evidence'.repeat(100_000),
  pool: [{ header: { kind: 'team', value: 'A' }, members: new Set([3, 5]), known: new Set([3, 5, 8]) }],
});

describe('Grid roster cache', () => {
  it('shares concurrent work and retains only the pool and hash after commit', async () => {
    const cache = createRosterCache();
    const build = vi.fn(async () => roster());
    const [first, second] = await Promise.all([cache.load('normal', 'today', build), cache.load('normal', 'today', build)]);
    expect(build).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0, coalesced: 1 });
    first.publish!();
    const hit = await cache.load('normal', 'today', build);
    expect(hit).toEqual({ rosterHash: first.rosterHash, pool: first.pool });
    expect(hit.pool[0].members.has(3)).toBe(true);
    expect(cache.stats()).toMatchObject({ entries: 1, hits: 1 });
    expect(cache.stats().bytes).toBeLessThan(1024);
  });

  it('replaces both difficulties across dates and expires inactive entries', async () => {
    const cache = createRosterCache();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      for (let day = 0; day < 10; day++) {
        for (const level of ['beginner', 'normal'] as const) {
          (await cache.load(level, String(day), async () => roster())).publish!();
        }
        expect(cache.stats().entries).toBe(2);
      }
      expect(cache.stats().evictions).toBe(18);
      clock.mockReturnValue(60_000);
      expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0, evictions: 20 });
    } finally {
      clock.mockRestore();
    }
  });

  it('retries failed or uncommitted builds and ignores stale commits', async () => {
    const cache = createRosterCache();
    const load = () => cache.load('normal', 'version', async () => roster());
    await expect(cache.load('normal', 'version', async () => { throw Error('failed'); })).rejects.toThrow('failed');
    const previous = await load();
    const current = await load();
    previous.publish!();
    expect(cache.stats()).toMatchObject({ entries: 0, builds: 3 });
    cache.clear();
    current.publish!();
    expect(cache.stats().entries).toBe(0);
  });

  it('still returns the board inputs when the pool exceeds its byte limit', async () => {
    const cache = createRosterCache();
    const large = roster();
    large.pool[0].header.value = 'x'.repeat(1024 * 1024);
    expect(await cache.load('normal', 'large', async () => large)).toBe(large);
    expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0, oversized: 1 });
  });
});
