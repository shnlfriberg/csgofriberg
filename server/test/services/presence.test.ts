import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { config } from '../../src/config';
import { db } from '../../src/db/knex';
import { ensureSchema } from '../../src/db/schema';
import { initRedis, redis, redisKey } from '../../src/redis';
import { getPresenceStats, ONLINE_STALE_MS } from '../../src/services/presence';
import { dailyCounts, dailySocketsKey, setDailyPresence } from '../../src/services/dailyPresence';
import { dailyChallengeMode } from '../../src/services/dailyChallenge';
import { activeGameKey, writeState } from '../../../games/location/server/store';
import { invalidateCached } from '../../src/services/queryCache';
import { dayAt } from '../../../games/grid/server/rules';
import { saveGame } from '../../../games/location/server/store';
import type { GameState } from '../../../games/location/server/types';
import { createOrResumeSingleGameWithStatus, deleteSingleGame, saveSingleGame } from '../../src/services/singleGameStore';
import { singlePresenceCategories, singlePresenceKey } from '../../src/services/singleGamePresence';
import { CHAIN_ROOMS_PRESENCE_KEY, CHAIN_SOLO_PRESENCE_KEY } from '../../../games/cs-chain/server/activeStore';
import { TIMELINE_FRIEND_PRESENCE_KEY } from '../../../games/timeline-sort/server/roomStore';

const oldPrefix = config.redisPrefix;
const ids: string[] = [];
beforeAll(async () => {
  if (!process.env.DB_URL?.includes('verification')) throw Error('ISOLATED_DB_REQUIRED');
  config.redisPrefix = `${oldPrefix}presence-${randomUUID()}:`;
  await ensureSchema();
  await initRedis();
});
afterAll(async () => {
  await db('card_matches').whereIn('id', ids).delete();
  const client = redis();
  if (client) for await (const keys of client.scanIterator({ MATCH: redisKey('*'), COUNT: 100 }))
    if (keys.length) await client.del(keys);
  config.redisPrefix = oldPrefix;
  await db.destroy();
});
const fresh = async () => { await invalidateCached('presence:modes:v2'); return getPresenceStats(); };

describe('admin presence by mode', () => {
  it('maintains tiny projections with game TTL and deletes them on finish', async () => {
    const client = redis()!;
    const { game } = await createOrResumeSingleGameWithStatus({ identityKey: 'g:projection', userId: null, guestKey: 'projection', mode: 'normal', targetPlayerId: 1 });
    expect(await client.get(singlePresenceKey(game.id))).toBe('classicSingle');
    expect(await client.pTTL(singlePresenceKey(game.id))).toBeGreaterThan(0);
    await client.del(singlePresenceKey(game.id));
    await client.pExpire(redisKey(`single:game:${game.id}`), 9000);
    expect(await singlePresenceCategories([game.id])).toEqual(['classicSingle']);
    const ttl = await client.pTTL(singlePresenceKey(game.id));
    expect(ttl).toBeGreaterThan(0); expect(ttl).toBeLessThanOrEqual(9000);
    game.kind = 'daily'; await saveSingleGame(game);
    expect(await singlePresenceCategories([game.id])).toEqual(['classicDaily']);
    await deleteSingleGame(game);
    expect(await client.get(singlePresenceKey(game.id))).toBeNull();
    expect(await singlePresenceCategories([game.id])).toEqual(['inactive']);
  });

  it('ignores corrupt legacy states and finished soup awaiting settlement without breaking the dashboard', async () => {
    const client = redis()!, now = Date.now();
    const baseline = (await fresh()).modes;
    for (const [id, raw] of [['bad', '{broken'], ['null', 'null'], ['ended', JSON.stringify({ variant: 'turtle-soup', soup: { status: 'won' } })]]) {
      await client.set(redisKey(`single:game:${id}`), raw, { EX: 60 });
      await client.zAdd(redisKey('presence:single'), { value: id, score: now + 60_000 });
    }
    await client.set(redisKey('room:broken-legacy'), '{broken', { EX: 60 });
    await client.zAdd(redisKey('presence:rooms'), { value: 'broken-legacy', score: now + 60_000 });
    expect((await fresh()).modes).toEqual(baseline);
    expect(await client.get(redisKey('single:game:bad'))).toBe('{broken');
  });

  it('counts distinct identities and classifies classic modes, excluding expired, finished and missing records', async () => {
    const client = redis()!;
    const now = Date.now();
    await client.zAdd(redisKey('presence:online'), [
      { value: 'u:1', score: now }, { value: 'g:1', score: now },
      { value: 'stale', score: now - ONLINE_STALE_MS - 1000 },
    ]);
    for (const [id, game] of Object.entries({ solo: {}, daily: { kind: 'daily' }, soup: { variant: 'turtle-soup' }, expired: {} })) {
      await client.set(redisKey(`single:game:${id}`), JSON.stringify(game), { EX: 60 });
      await client.zAdd(redisKey('presence:single'), { value: id, score: id === 'expired' ? now - 1 : now + 60_000 });
    }
    await client.zAdd(redisKey('presence:single'), { value: 'missing', score: now + 60_000 });
    for (const [id, gameMode, status] of [
      ['classic', 'classic', 'waiting'], ['relay', 'relay', 'playing'], ['2v2', 'relay2v2', 'round_over'], ['done', 'classic', 'finished'],
    ]) {
      await client.hSet(redisKey(`room:${id}:meta`), { gameMode, status });
      await client.zAdd(redisKey('presence:rooms'), { value: id, score: now + 60_000 });
    }
    const stats = await fresh();
    expect(stats.onlineUsers).toBe(2);
    expect(stats.modes).toMatchObject({ classicSingle: 1, classicDaily: 0, turtleSoup: 1, classicRooms: 1, relayRooms: 1, relay2v2Rooms: 1 });
    // Same total, different categories: the returned snapshot must reflect it.
    await client.hSet(redisKey('room:classic:meta'), 'gameMode', 'relay');
    expect((await fresh()).modes).toMatchObject({ classicRooms: 0, relayRooms: 2 });
  });

  it('backfills retained location games once and follows atomic save/finish and expiry', async () => {
    const client = redis()!;
    const now = Date.now();
    await client.del(redisKey('presence:location:index-v1'));
    await client.set(redisKey('location:game:invalid-expiry'), JSON.stringify({ id: 'invalid-expiry', mode: 'daily', status: 'playing', expiresAt: 'invalid' }), { EX: 60 });
    for (const [id, mode, status, expiresAt] of [
      ['legacy-daily', 'daily', 'ready', now + 60_000],
      ['legacy-random', 'random', 'playing', now + 60_000],
      ['legacy-done', 'random', 'finished', now + 60_000],
      ['legacy-expired', 'daily', 'playing', now - 1],
    ] as const) await client.set(redisKey(`location:game:${id}`), JSON.stringify({ id, mode, status, expiresAt }), { EX: 60 });
    await client.set(redisKey('location:room:active'), '{}', { EX: 60 });
    await client.zAdd(redisKey('location:rooms'), [{ value: 'active', score: now - 5000 }, { value: 'missing', score: now + 60_000 }]);
    expect((await fresh()).modes).toMatchObject({ locationDaily: 0, locationRandom: 1, locationRooms: 1 });
    const game = { id: 'new-random', mode: 'random', status: 'ready', expiresAt: now + 60_000, owner: { key: 'g:test' }, difficulty: 'easy' } as GameState;
    await saveGame(game);
    expect((await fresh()).modes.locationRandom).toBe(2);
    await saveGame({ ...game, status: 'finished' });
    expect((await fresh()).modes.locationRandom).toBe(1);
    await client.zAdd(redisKey('presence:location:random'), { value: 'legacy-random', score: now - 1 });
    expect((await fresh()).modes.locationRandom).toBe(0);
  });

  it('counts card scenes without loading payloads and excludes terminal matches', async () => {
    const baseline = (await fresh()).modes;
    for (const [scene, status] of [
      ['practice', 'playing'], ['daily', 'playing'], ['friend', 'waiting'], ['ranked', 'preparing'],
      ['friend', 'roundOver'], ['practice', 'finished'], ['daily', 'cancelled'],
    ]) {
      const id = randomUUID(); ids.push(id);
      await db('card_matches').insert({ id, scene, status, variant: 'infinite', revision: 0, due_at: null, payload: 'not needed for counts' });
    }
    const modes = (await fresh()).modes;
    expect(modes.cardSingle - baseline.cardSingle).toBe(1);
    expect(modes.cardDaily - baseline.cardDaily).toBe(0);
    expect(modes.cardFriend - baseline.cardFriend).toBe(2);
    expect(modes.cardRanked - baseline.cardRanked).toBe(1);
  });
  it('counts resumable grid practice but requires a visible, current official board for daily', async () => {
    const now = Date.now(), owner = 'g:' + randomUUID(), key = randomUUID(), baseline = (await fresh()).modes;
    await db('grid_rosters').insert({ hash: key, payload: '{}' });
    await db('grid_puzzles').insert({ id: key, roster: key, day: null, payload: '{}' });
    try {
      const games = [
        { mode: 'practice', expires_at: now + 60000, left_at: now },
        { mode: 'practice', expires_at: now - 1 },
        { mode: 'practice', slot: null },
        { mode: 'daily', day: dayAt(now) },
        { mode: 'daily', day: dayAt(now), slot: null },
        { mode: 'daily', day: dayAt(now - 86400000) },
        { mode: 'daily', day: dayAt(now), finished: true },
      ];
      for (const game of games) {
        const id = randomUUID();
        await db('grid_games').insert({
          id, owner, puzzle: key, moves: '[]', score: 0, version: 0,
          slot: randomUUID(), finished: false, created_at: now, ...game,
        });
        if (game.mode === 'daily') await setDailyPresence(id, owner, { mode: 'gridDaily', gameId: id });
      }
      const counts = (await fresh()).modes;
      expect(counts.gridDaily - baseline.gridDaily).toBe(1);
      expect(counts.gridPractice - baseline.gridPractice).toBe(1);
    } finally {
      await db('grid_games').where({ owner }).delete();
      await db('grid_puzzles').where({ id: key }).delete();
      await db('grid_rosters').where({ hash: key }).delete();
    }
  });
  it('excludes older and idle daily attempts, deduplicates tabs and never edits saved timeline games', async () => {
    const now = Date.now(), owner = 'g:' + randomUUID(), day = dayAt(now);
    const gameId = randomUUID(), old = randomUUID();
    const signal = { mode: 'timelineDaily', gameId } as const;
    try {
      await redis()!.set(redisKey('presence:daily:socket:corrupt'), '{', { EX: 30 });
      await redis()!.zAdd(dailySocketsKey(), { value: 'corrupt', score: now + 30000 });
      for (const id of [gameId, old]) {
        await db('timeline_games').insert({ id, owner, display_name: 'Test', slot: id, scene: 'daily',
          status: 'playing', day: id === old ? dayAt(now - 86400000) : day,
          mode: 'normal', deck: '{}', size: 5, created_at: now, expires_at: null });
      }
      await setDailyPresence('old', owner, { ...signal, gameId: old });
      await setDailyPresence('other', 'g:other', signal);
      expect((await fresh()).modes.timelineDaily).toBe(0);
      await setDailyPresence('a', owner, signal);
      await setDailyPresence('b', owner, { gameId, mode: 'timelineDaily' });
      expect((await fresh()).modes.timelineDaily).toBe(1);
      expect(await redis()!.ttl(redisKey('presence:daily:socket:b'))).toBeGreaterThan(0);
      expect((await dailyCounts(now + 301_000)).timelineDaily).toBe(0);
      await setDailyPresence('a', owner, null);
      expect((await fresh()).modes.timelineDaily).toBe(1);
      await redis()!.zAdd(dailySocketsKey(), { value: 'b', score: Date.now() - 1 });
      expect((await fresh()).modes.timelineDaily).toBe(0);
      expect(await redis()!.zScore(dailySocketsKey(), 'b')).toBeNull();
      await setDailyPresence('a', owner, signal);
      expect((await fresh()).modes.timelineDaily).toBe(1);
      expect(await db('timeline_games').where({ owner, status: 'playing' }).whereNull('expires_at').pluck('id'))
        .toEqual(expect.arrayContaining([old, gameId]));
      await db('timeline_games').where({ id: gameId }).update({ status: 'finished' });
      expect((await fresh()).modes.timelineDaily).toBe(0);
    } finally {
      await db('timeline_games').where({ owner }).delete();
    }
  });
  it('validates Redis-backed daily owners and rejects finished or replaced boards despite stale tabs', async () => {
    const owner = { key: 'g:' + randomUUID(), userId: null, name: 'Guest' };
    const now = Date.now(), expiresAt = now + 60000;
    const { game } = await createOrResumeSingleGameWithStatus({ identityKey: owner.key, userId: null,
      guestKey: owner.key.slice(2), mode: dailyChallengeMode(dayAt(now), 'normal'), kind: 'daily', targetPlayerId: 1, expiresAt });
    const map = randomUUID(), active = activeGameKey({ owner, difficulty: 'normal', mode: 'daily' });
    const location = redisKey('presence:location:daily');
    await writeState(active, map, 60);
    await redis()!.zAdd(location, { value: map, score: expiresAt });
    const classic = { mode: 'classicDaily', gameId: game.id } as const;
    const geo = { mode: 'locationDaily', gameId: map } as const;
    await setDailyPresence('c', 'g:wrong', classic);
    await setDailyPresence('l', 'g:wrong', geo);
    expect(await dailyCounts(now)).toMatchObject({ classicDaily: 0, locationDaily: 0 });
    await setDailyPresence('c', owner.key, classic);
    await setDailyPresence('l', owner.key, geo);
    expect((await fresh()).modes).toMatchObject({ classicDaily: 1, locationDaily: 1 });
    await writeState(active, randomUUID(), 60);
    await deleteSingleGame(game);
    expect((await fresh()).modes).toMatchObject({ classicDaily: 0, locationDaily: 0 });
    await writeState(active, map, 60);
    await redis()!.zRem(location, map);
    expect((await fresh()).modes.locationDaily).toBe(0);
  });
  it('requires a matching card seat and an unexpired daily match without decoding match payloads', async () => {
    const owner = 'u:301', id = randomUUID(), signal = { mode: 'cardDaily', gameId: id } as const;
    ids.push(id);
    await db('card_matches').insert({ id, scene: 'daily', status: 'playing', variant: 'infinite',
      revision: 0, due_at: Date.now() + 60000, payload: 'not needed' });
    await db('card_seats').insert({ match_id: id, identity_key: owner, revision: 0, payload: '{}' });
    try {
      await setDailyPresence('card', 'u:302', signal);
      expect((await fresh()).modes.cardDaily).toBe(0);
      await setDailyPresence('card', owner, signal);
      expect((await fresh()).modes.cardDaily).toBe(1);
      await db('card_matches').where({ id }).update({ due_at: Date.now() - 1 });
      expect((await fresh()).modes.cardDaily).toBe(0);
    } finally {
      await db('card_seats').where({ match_id: id }).delete();
    }
  });
  it('counts and prunes Redis-backed chain solo, chain rooms, and timeline friend rooms', async () => {
    const client = redis()!;
    const now = Date.now();
    const baseline = (await fresh()).modes;
    await client.zAdd(CHAIN_SOLO_PRESENCE_KEY(), [
      { value: 'chain-solo-active', score: now + 60_000 },
      { value: 'chain-solo-expired', score: now - 1 },
    ]);
    await client.zAdd(CHAIN_ROOMS_PRESENCE_KEY(), [
      { value: 'chain-room-active', score: now + 60_000 },
      { value: 'chain-room-expired', score: now - 1 },
    ]);
    await client.zAdd(TIMELINE_FRIEND_PRESENCE_KEY(), [
      { value: 'tl-friend-active', score: now + 60_000 },
      { value: 'tl-friend-expired', score: now - 1 },
    ]);
    const stats = (await fresh()).modes;
    expect(stats.chainSolo - baseline.chainSolo).toBe(1);
    expect(stats.chainRooms - baseline.chainRooms).toBe(1);
    expect(stats.timelineFriend - baseline.timelineFriend).toBe(1);
    expect(await client.zScore(CHAIN_SOLO_PRESENCE_KEY(), 'chain-solo-expired')).toBeNull();
    expect(await client.zScore(CHAIN_ROOMS_PRESENCE_KEY(), 'chain-room-expired')).toBeNull();
    expect(await client.zScore(TIMELINE_FRIEND_PRESENCE_KEY(), 'tl-friend-expired')).toBeNull();
  });
});
