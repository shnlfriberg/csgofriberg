import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../../../../server/src/config';
import { initDb } from '../../../../server/src/db/init';
import { db } from '../../../../server/src/db/knex';
import { initRedis } from '../../../../server/src/redis';
import { invalidateCached } from '../../../../server/src/services/queryCache';
import { errorHandler } from '../../../../server/src/middleware/common';
import locationRoutes from '../../server/routes';
import { loadGame, saveGame } from '../../server/store';
import { ensureDaily } from '../../server/games';
import { startLocationDailyScheduler } from '../../server/dailyScheduler';
import { MIX } from '../../server/rules';
import type { Difficulty, Identity } from '../../server/types';
import { seedLocationFixtures } from './database';
import gameRoutes from '../../../../server/src/routes/game';
import statsRoutes from '../../../../server/src/routes/stats';

describe('location HTTP lifecycle', () => {
  let server: http.Server; let base = ''; let clean: () => Promise<void>;
  const identity: Identity = { key: `g:location-test-http-${randomUUID()}`, userId: null, name: 'Guest' };
  const cookie = jwt.sign({ key: identity.key.slice(2), typ: 'guest' }, config.jwtSecret, { expiresIn: '1h' });
  async function req(path: string, body?: unknown, other = false, prefix = '/api/location') {
    const response = await fetch(`${base}${prefix}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Cookie: `csgofriberg_guest=${other ? jwt.sign({ key: 'location-test-other', typ: 'guest' }, config.jwtSecret) : cookie}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  beforeAll(async () => {
    await initDb(); await initRedis(); clean = await seedLocationFixtures();
    const app = express(); app.use(express.json()); app.use('/api/location', locationRoutes); app.use('/api/game', gameRoutes); app.use('/api/stats', statsRoutes); app.use(errorHandler);
    server = app.listen(0); await new Promise<void>(resolve => server.once('listening', resolve)); base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await clean(); });
  it('fixes three disjoint daily decks and excludes their capture points from random games', async () => {
    // Two server instances start without any player/admin generation request.
    const stops = [startLocationDailyScheduler(), startLocationDailyScheduler()];
    await Promise.all(stops.map((stop) => stop()));
    const rows = await db('location_daily').select();
    expect(rows).toHaveLength(1);
    const generated = JSON.parse(rows[0].payload);
    expect(await ensureDaily()).toEqual(generated);
    const daily = await ensureDaily(); const items = Object.values(daily.decks).flat(); expect(new Set(items.map(q => q.question.capturePointId)).size).toBe(15);
    for (const difficulty of ['easy', 'normal', 'hard'] as Difficulty[]) {
      expect(Object.fromEntries(['easy', 'medium', 'hard'].map(t => [t, daily.decks[difficulty].filter(q => q.question.tier === t).length]))).toEqual(MIX[difficulty]);
      // 单人 runs on the shared single-player API.
      const created = await req('/start', { variant: 'location', mode: difficulty }, false, '/api/game'); expect(created.status).toBe(200);
      const stored = (await loadGame(created.data.gameId, identity))!;
      expect(stored.questions.every(q => !items.some(d => d.question.capturePointId === q.question.capturePointId))).toBe(true);
      const resume = await req('/start', { variant: 'location', mode: difficulty }, false, '/api/game'); expect(resume.data.gameId).toBe(stored.id);
      const input = { mapId: 'test_location', floorId: 'upper', u: .4, v: .5, round: 1, version: 0, requestId: randomUUID() };
      const answered = await req(`/${stored.id}/guess`, input, false, '/api/game');
      expect(answered.data).toMatchObject({ base: 0, version: 1, answered: 1 });
      expect((await req(`/${stored.id}/guess`, input, false, '/api/game')).data).toMatchObject({ gameId: stored.id, version: 1, answered: 1 });
      expect((await req(`/${stored.id}/guess`, { ...input, u: .6 }, false, '/api/game')).status).toBe(409);
      expect((await req(`/${stored.id}/guess`, { ...input, requestId: randomUUID() }, false, '/api/game')).data.code).toBe('LOCATION_STALE_STATE');
      expect((await req(`/${stored.id}/state`, undefined, true, '/api/game')).status).toBe(404);
    }
    // The 图寻 endpoint itself only starts daily games now.
    expect((await req('/games', { mode: 'random', difficulty: 'normal' })).status).toBe(400);
  });
  it('resumes daily progress, abandons without consuming submission, and hides every result until final submit', async () => {
    let game = (await req('/games', { mode: 'daily', difficulty: 'normal' })).data;
    await req(`/games/${game.id}/answers`, { mapId: 'test_location', floorId: 'upper', u: .5, v: .5, round: 1, version: 0, requestId: randomUUID() });
    expect((await req('/games', { mode: 'daily', difficulty: 'normal' })).data.answered).toBe(1);
    expect((await req(`/games/${game.id}/abandon`, {})).status).toBe(200);
    const oldId = game.id; game = (await req('/games', { mode: 'daily', difficulty: 'normal' })).data; expect(game.id).not.toBe(oldId);
    const snapshots = (await loadGame(game.id, identity))!.questions;
    for (let round = 1; round <= 5; round++) {
      const q = snapshots[round - 1].question;
      const answer = await req(`/games/${game.id}/answers`, { mapId: q.mapId, floorId: q.floorId, u: q.u, v: q.v, round, version: round - 1, requestId: randomUUID() });
      expect(answer.status).toBe(200); game = answer.data; expect(game.results).toEqual([]); expect(game.totalScore).toBeNull(); expect(game).not.toHaveProperty('questions');
      expect((await req(`/games/${game.id}`)).data.results).toEqual([]);
      expect((await req(`/games/${game.id}/replay?variant=location`, undefined, false, '/api/stats')).status).toBe(404);
    }
    expect(game.status).toBe('ready');
    const submissions = await Promise.all([req(`/games/${game.id}/submit`, {}), req(`/games/${game.id}/submit`, {})]);
    expect(submissions.map(s => s.status)).toEqual([200, 200]); expect(submissions.every(s => s.data.totalScore === 25000)).toBe(true);
    expect(Number((await db('location_daily_attempts').where({ identity_key: identity.key, difficulty: 'normal' }).count('* as count').first())!.count)).toBe(1);
    expect(Number((await db('location_results').where({ identity_key: identity.key, game_id: game.id }).count('* as count').first())!.count)).toBe(1);
    expect((await req('/games', { mode: 'daily', difficulty: 'normal' })).data.status).toBe('finished');
    expect((await req(`/games/${game.id}/abandon`, {})).status).toBe(409);
    expect((await req(`/games/${game.id}/replay?variant=location`, undefined, false, '/api/stats')).data.totalScore).toBe(25000);
  });
  it('expires unfinished games and keeps scores independent of catalog edits', async () => {
    const created = await req('/games', { mode: 'daily', difficulty: 'easy' }); const game = (await loadGame(created.data.id, identity))!;
    const map = game.maps.find(m => m.id === 'test_location')!;
    const fixed = await ensureDaily();
    await db('location_maps').where({ id: map.id }).update({ payload: JSON.stringify({ ...map, enabled: false, version: 2, width: 2000 }) });
    const stop = startLocationDailyScheduler(); await stop();
    expect(await ensureDaily()).toEqual(fixed);
    expect((await loadGame(game.id, identity))!.questions[0].map.version).toBe(1);
    expect((await ensureDaily()).decks.easy[0].map.version).toBe(1);
    game.expiresAt = Date.now() - 1; await saveGame(game);
    expect((await req(`/games/${game.id}`)).status).toBe(410);
    const previous = config.showLeaderboard; config.showLeaderboard = false;
    try { expect((await req('/leaderboard')).status).toBe(403); } finally { config.showLeaderboard = previous; }
  });
  it('hides banned and opted-out accounts, restores unbanned entries, and preserves historical results', async () => {
    const date = '2024-01-02', ids: number[] = [];
    const previous = config.showLeaderboard; config.showLeaderboard = true;
    try {
      for (const badDate of ['2023-12-31', '2099-01-01', '2025-02-30', 'not-a-date']) {
        const rejected = await req(`/leaderboard?date=${badDate}`);
        expect(rejected.status, badDate).toBe(400);
        expect(rejected.data).toEqual({ code: 'VALIDATION_FAILED' });
      }
      for (let i = 0; i < 3; i++) {
        const [user] = await db('users').insert({ username: `board_${randomUUID().slice(0, 16)}`, password_hash: 'unused',
          banned_at: i === 1 ? new Date().toISOString() : null, leaderboard_hidden: i === 2 }).returning('id');
        const id = Number(user.id); ids.push(id);
        await db('location_results').insert({ game_id: randomUUID(), identity_key: `u:${id}`, user_id: id, mode: 'daily',
          difficulty: 'normal', date, score: (i + 1) * 5000, finished_at: Date.now(), payload: '{}' });
      }
      const before = await db('location_results').whereIn('user_id', ids).orderBy('user_id');
      expect((await req(`/leaderboard?date=${date}`)).data.items.map((p: any) => p.score)).toEqual([5000]);
      await db('users').where({ id: ids[1] }).update({ banned_at: null });
      await invalidateCached(`location:leaderboard:${date}:normal`);
      expect((await req(`/leaderboard?date=${date}`)).data.items.map((p: any) => [p.score, p.rank])).toEqual([[10000, 1], [5000, 2]]);
      expect(await db('location_results').whereIn('user_id', ids).orderBy('user_id')).toEqual(before);
    } finally {
      config.showLeaderboard = previous;
      await db('location_results').whereIn('user_id', ids).delete();
      await db('users').whereIn('id', ids).delete();
    }
  });
});
