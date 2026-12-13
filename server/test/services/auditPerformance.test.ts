import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { ensureSchema } from '../../src/db/schema';
import { db } from '../../src/db/knex';
import { initRedis, redis, redisKey } from '../../src/redis';
import { invalidateCached } from '../../src/services/queryCache';
import {
  invalidateLocationPersonalStats,
  LOCATION_GLOBAL_STATS_CACHE_KEY,
  locationStatistics,
} from '../../../games/location/server/statistics';
import { CARD_GLOBAL_STATS_CACHE_KEY, cardReplays, cardStats, invalidateCardPersonalStats } from '../../../games/card-link/server/stats';
import { CHAIN_GLOBAL_STATS_CACHE_KEY, invalidateChainPersonalStats, statistics as chainStatistics } from '../../../games/cs-chain/server/stats';
import { gridGlobalStatsCacheKey, invalidateGridPersonalStats, statistics as gridStatistics } from '../../../games/grid/server/stats';
import { invalidateTimelineSummary, statistics as timelineStatistics, TIMELINE_GLOBAL_STATS_CACHE_KEY } from '../../../games/timeline-sort/server/stats';
import { seatId } from '../../../games/card-link/server/views';

beforeAll(async () => { await ensureSchema(); await initRedis(); });

describe('bounded statistics and replay listing work', () => {
  it('reuses one grouped global cache across difficulty subsets and keeps personal stats invalidated on write', async () => {
    const owner = `g:stats-budget-${randomUUID()}`, ids = [randomUUID(), randomUUID()];
    const key = LOCATION_GLOBAL_STATS_CACHE_KEY;
    const insert = (id: string) => db('location_results').insert({ game_id: id, identity_key: owner,
      mode: 'random', difficulty: 'normal', score: 1000, finished_at: Date.now(), payload: '{}' });
    let globalScans = 0;
    let personalScans = 0;
    const query = ({ sql }: { sql: string }) => {
      if (sql.includes('from `location_results`') && sql.includes('group by')) {
        if (sql.includes('`identity_key` =')) personalScans++;
        else globalScans++;
      }
    };
    try {
      await insert(ids[0]);
      await invalidateCached(key);
      await invalidateLocationPersonalStats(owner);
      const before = await locationStatistics(owner, ['easy', 'normal', 'hard']);
      db.on('query', query);
      // Switching difficulty filters reuses both grouped personal and global caches with zero SQL queries.
      const normalOnly = await locationStatistics(owner, ['normal']);
      expect(normalOnly.personal.singleGames).toBe(before.personal.singleGames);
      expect(globalScans).toBe(0);
      expect(personalScans).toBe(0);

      await insert(ids[1]);
      await invalidateLocationPersonalStats(owner);
      const after = await locationStatistics(owner, ['easy', 'normal', 'hard']);
      expect(after.personal.singleGames).toBe(before.personal.singleGames + 1);
      expect(after.global).toEqual(before.global);
      expect(globalScans).toBe(0);
      expect(personalScans).toBe(1);

      const ttl = await redis()!.ttl(redisKey(`cache:${key}`));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(360);
      await invalidateCached(key);
      expect((await locationStatistics(owner, ['easy', 'normal', 'hard'])).global.singleGames).toBe(before.global.singleGames + 1);
      expect(globalScans).toBe(1);
    } finally {
      db.off('query', query);
      await db('location_results').whereIn('game_id', ids).delete();
      await invalidateCached(key);
      await invalidateLocationPersonalStats(owner);
    }
  });
  it('lists projected results without loading replay blobs and still reads legacy rows', async () => {
    const id = randomUUID(), owner = { key: `g:replay-budget-${randomUUID()}`, userId: null, name: 'Synthetic' };
    const summary = { dailyPractice: false, rounds: 1, retired: false, rank: 1 };
    const replay = { storageVersion: 1, match: { id, variant: 'unlimited', scene: 'friend', day: null, rulesVersion: 1,
      graphVersion: 'a'.repeat(64), questions: [{ start: 1, end: 2 }] }, players: [
      { id: seatId(owner.key), name: 'Synthetic', retired: false, results: [{ path: [1, 2], elapsed: 20 }] },
      { id: seatId('g:other'), name: 'Other', retired: false, results: [{ path: [1, 3, 2], elapsed: 10 }] },
    ] };
    await db('card_results').insert({ match_id: id, created_at: 1, payload: 'must-not-read-this-blob' });
    await db('card_participants').insert({ match_id: id, identity_key: owner.key, variant: 'unlimited', scene: 'friend',
      solved: 1, hops: 1, elapsed: 20, replay_summary: JSON.stringify(summary) });
    const queries: string[] = [], query = ({ sql }: { sql: string }) => { queries.push(sql); };
    db.on('query', query);
    try {
      const options = { variant: 'unlimited' as const, scene: 'all' as const, page: 1 };
      const projected = await cardReplays(owner, options);
      expect(projected.items[0]).toMatchObject(summary);
      expect(queries.some(sql => sql.includes('`payload`'))).toBe(false);
      await db('card_results').where({ match_id: id }).update({ payload: JSON.stringify(replay) });
      await db('card_participants').where({ match_id: id }).update({ replay_summary: null });
      expect(await cardReplays(owner, options)).toEqual(projected);
    } finally {
      db.off('query', query); await db('card_participants').where({ match_id: id }).delete(); await db('card_results').where({ match_id: id }).delete();
    }
  });

  it('serves filter switches for card-link, cs-chain, grid, and timeline-sort from grouped caches with zero extra SQL queries', async () => {
    const tag = randomUUID();
    const ownerKey = `g:grouped-cache-${tag}`;
    const cardOwner = { key: ownerKey, userId: null, name: 'GroupedCache' };
    await invalidateCached(
      CARD_GLOBAL_STATS_CACHE_KEY,
      CHAIN_GLOBAL_STATS_CACHE_KEY,
      gridGlobalStatsCacheKey(),
      TIMELINE_GLOBAL_STATS_CACHE_KEY,
    );
    await Promise.all([
      invalidateCardPersonalStats(ownerKey),
      invalidateChainPersonalStats(ownerKey),
      invalidateGridPersonalStats(ownerKey),
      invalidateTimelineSummary(ownerKey),
    ]);

    // Warm each mode once.
    await Promise.all([
      cardStats(cardOwner, 'unlimited'),
      chainStatistics(ownerKey),
      gridStatistics(ownerKey, 'all'),
      timelineStatistics(ownerKey, {}),
    ]);

    const queries: string[] = [];
    const onQuery = ({ sql }: { sql: string }) => { queries.push(sql); };
    db.on('query', onQuery);
    try {
      await Promise.all([
        cardStats(cardOwner, 'limited'),
        cardStats(cardOwner, 'unlimited'),
        chainStatistics(ownerKey, 'solo'),
        chainStatistics(ownerKey, 'friend'),
        chainStatistics(ownerKey, 'match'),
        gridStatistics(ownerKey, 'beginner', 'practice'),
        gridStatistics(ownerKey, 'normal', 'daily'),
        timelineStatistics(ownerKey, { mode: 'normal', hand: 5, scene: 'practice' }),
        timelineStatistics(ownerKey, { mode: 'hard', hand: 7, scene: 'daily' }),
        timelineStatistics(ownerKey, { mode: 'historian', scene: 'friend' }),
      ]);
      expect(queries).toEqual([]);
    } finally {
      db.off('query', onQuery);
    }
  });
});
