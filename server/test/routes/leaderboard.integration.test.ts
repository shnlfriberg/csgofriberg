import { randomUUID } from 'node:crypto';
import http from 'http';
import express from 'express';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import leaderboardRoutes from '../../src/routes/leaderboard';
import { errorHandler } from '../../src/middleware/common';
import { db } from '../../src/db/knex';
import { initDb } from '../../src/db/init';
import { initRedis } from '../../src/redis';
import { initPlayerCache } from '../../src/services/playerCache';
import { invalidateCached } from '../../src/services/queryCache';
import { signToken, userNameFromUsername } from '../../src/middleware/auth';
import { config } from '../../src/config';
import { allLeaderboardCacheKeys } from '../../src/services/leaderboardCache';

let server: http.Server;
let baseUrl: string;

describe('leaderboard', () => {
  const originalPrefix = config.redisPrefix;

  beforeAll(async () => {
    config.redisPrefix = `${originalPrefix}leaderboard-${randomUUID()}:`;
    await initDb();
    await initRedis();
    await initPlayerCache();
    const app = express();
    app.use('/api/leaderboard', leaderboardRoutes);
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    try {
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      config.redisPrefix = originalPrefix;
    }
  });

  it('returns at most 50 users with anonymous display IDs', async () => {
    const stamp = Date.now();
    const users = Array.from({ length: 51 }, (_, index) => ({
      username: `leaderboard-${stamp}-${index}`,
      password_hash: 'not-used',
      role: 'user',
      token_version: 0,
    }));
    const inserted = await db('users').insert(users).returning(['id', 'username']);
    const userIds = inserted.map((row: any) => Number(row.id));
    const [target] = await db('players').select('id').limit(1);
    await db('games').insert(inserted.map((row: any, index: number) => ({
      session_id: `leaderboard-${stamp}-${index}`,
      user_id: Number(row.id),
      target_player_id: Number(target.id),
      mode: 'easy',
      guesses: '[]',
      status: 'won',
      guess_count: 1,
      finished_at: db.fn.now(),
    })));
    await db('games').insert([
      {
        session_id: `leaderboard-${stamp}-beginner-win`,
        user_id: userIds[0],
        target_player_id: Number(target.id),
        mode: 'beginner',
        guesses: '[]',
        status: 'won',
        guess_count: 1,
        finished_at: db.fn.now(),
      },
      {
        session_id: `leaderboard-${stamp}-easy-extra`,
        user_id: userIds[0],
        target_player_id: Number(target.id),
        mode: 'easy',
        guesses: '[]',
        status: 'won',
        guess_count: 1,
        finished_at: db.fn.now(),
      },
      {
        session_id: `leaderboard-${stamp}-normal-a-win`,
        user_id: userIds[0],
        target_player_id: Number(target.id),
        mode: 'normal',
        guesses: '[]',
        status: 'won',
        guess_count: 2,
        finished_at: db.fn.now(),
      },
      {
        session_id: `leaderboard-${stamp}-normal-a-loss`,
        user_id: userIds[0],
        target_player_id: Number(target.id),
        mode: 'normal',
        guesses: '[]',
        status: 'lost',
        guess_count: 8,
        finished_at: db.fn.now(),
      },
      {
        session_id: `leaderboard-${stamp}-normal-b-win`,
        user_id: userIds[1],
        target_player_id: Number(target.id),
        mode: 'normal',
        guesses: '[]',
        status: 'won',
        guess_count: 3,
        finished_at: db.fn.now(),
      },
      {
        session_id: `leaderboard-${stamp}-normal-a-second-win`,
        user_id: userIds[0],
        target_player_id: Number(target.id),
        mode: 'normal',
        guesses: '[]',
        status: 'won',
        guess_count: 4,
        finished_at: db.fn.now(),
      },
    ]);
    const matchRows = await db('match_records')
      .insert([0, 1, 2, 3].map((index) => ({
        room_id: `leaderboard-${stamp}-${index}`,
        db_type: index === 3 ? 'normal' : 'easy',
        bo_type: 1,
        replay: '[]',
      })))
      .returning('id');
    const matchIds = matchRows.map((row: any) => Number(typeof row === 'object' ? row.id : row));
    await db('match_players').insert([
      { match_id: matchIds[0], user_id: userIds[0], player_key: `u:${userIds[0]}`, player_name: '', score: 1, is_winner: true },
      { match_id: matchIds[0], player_key: `g:leaderboard-${stamp}-0`, player_name: '', score: 0, is_winner: false },
      { match_id: matchIds[1], user_id: userIds[0], player_key: `u:${userIds[0]}`, player_name: '', score: 0, is_winner: false },
      { match_id: matchIds[1], player_key: `g:leaderboard-${stamp}-1`, player_name: '', score: 1, is_winner: true },
      { match_id: matchIds[2], user_id: userIds[1], player_key: `u:${userIds[1]}`, player_name: '', score: 1, is_winner: true },
      { match_id: matchIds[2], player_key: `g:leaderboard-${stamp}-2`, player_name: '', score: 0, is_winner: false },
      { match_id: matchIds[3], user_id: userIds[0], player_key: `u:${userIds[0]}`, player_name: '', score: 1, is_winner: true },
      { match_id: matchIds[3], player_key: `g:leaderboard-${stamp}-3`, player_name: '', score: 0, is_winner: false },
    ]);
    await invalidateCached(...allLeaderboardCacheKeys());

    try {
      const beginnerResponse = await fetch(`${baseUrl}/api/leaderboard?mode=single&difficulty=beginner`);
      const beginnerData = await beginnerResponse.json();
      expect(beginnerResponse.status).toBe(200);
      expect(beginnerData).toMatchObject({ mode: 'single', difficulty: 'beginner' });
      expect(beginnerData.items[0]).toMatchObject({ id: userIds[0], wins: 1, total: 1 });

      const response = await fetch(`${baseUrl}/api/leaderboard?mode=single&difficulty=easy`);
      const data = await response.json();
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(response.headers.get('vary')?.toLowerCase()).toContain('cookie');
      expect(data).toMatchObject({ mode: 'single', difficulty: 'easy' });
      expect(data.items).toHaveLength(50);
      expect(data.items[0]).toMatchObject({ id: userIds[0], wins: 2, total: 2, winRate: 1 });
      expect(data.items.every((row: any) => /^用户#[0-9A-Z]{5}$/.test(row.displayId))).toBe(true);
      expect(data.items.every((row: any) => !Object.hasOwn(row, 'username'))).toBe(true);
      expect(data.currentUser).toBeNull();

      const normalResponse = await fetch(`${baseUrl}/api/leaderboard?mode=single&difficulty=normal`);
      const normalData = await normalResponse.json();
      expect(normalResponse.status).toBe(200);
      expect(normalData).toMatchObject({ mode: 'single', difficulty: 'normal' });
      expect(normalData.items[0]).toMatchObject({ id: userIds[0], wins: 2, total: 3, winRate: 2 / 3 });
      expect(normalData.items.find((row: any) => row.id === userIds[0])).toMatchObject({
        wins: 2,
        total: 3,
        winRate: 2 / 3,
      });

      const multiResponse = await fetch(`${baseUrl}/api/leaderboard?mode=multi&difficulty=easy`);
      const multiData = await multiResponse.json();
      expect(multiResponse.status).toBe(200);
      expect(multiData).toMatchObject({ mode: 'multi', difficulty: 'easy' });
      const multiUserRows = multiData.items.filter((row: any) => userIds.includes(row.id));
      expect(multiUserRows).toHaveLength(2);
      expect(multiData.items.findIndex((row: any) => row.id === userIds[1]))
        .toBeLessThan(multiData.items.findIndex((row: any) => row.id === userIds[0]));
      expect(multiData.items.find((row: any) => row.id === userIds[1])).toMatchObject({
        wins: 1,
        total: 1,
        winRate: 1,
      });
      expect(multiData.items.find((row: any) => row.id === userIds[0])).toMatchObject({
        wins: 1,
        total: 2,
        winRate: 1 / 2,
        avgGuesses: null,
      });

      const multiNormalResponse = await fetch(`${baseUrl}/api/leaderboard?mode=multi&difficulty=normal`);
      const multiNormalData = await multiNormalResponse.json();
      expect(multiNormalResponse.status).toBe(200);
      expect(multiNormalData).toMatchObject({ mode: 'multi', difficulty: 'normal' });
      expect(multiNormalData.items.filter((row: any) => userIds.includes(row.id))).toEqual([
        expect.objectContaining({ id: userIds[0], wins: 1, total: 1, winRate: 1 }),
      ]);

      const token = signToken({ id: userIds[0], token_version: 0 });
      const ownResponse = await fetch(`${baseUrl}/api/leaderboard?mode=single&difficulty=normal`, {
        headers: { Cookie: `csgofriberg_session=${token}` },
      });
      const ownData = await ownResponse.json();
      expect(ownResponse.status).toBe(200);
      expect(ownData.currentUser).toEqual({
        displayId: userNameFromUsername(users[0].username),
        rank: expect.any(Number),
      });

      await db('users').where({ id: userIds[0] }).update({ leaderboard_hidden: true });
      await invalidateCached(...allLeaderboardCacheKeys());
      for (const [hiddenMode, hiddenDifficulty] of [
        ['single', 'beginner'],
        ['single', 'easy'],
        ['single', 'normal'],
        ['multi', 'easy'],
        ['multi', 'normal'],
      ]) {
        const hiddenResponse = await fetch(
          `${baseUrl}/api/leaderboard?mode=${hiddenMode}&difficulty=${hiddenDifficulty}`,
          {
          headers: { Cookie: `csgofriberg_session=${token}` },
          }
        );
        const hiddenData = await hiddenResponse.json();
        expect(hiddenResponse.status).toBe(200);
        expect(hiddenData.items.some((row: any) => row.id === userIds[0])).toBe(false);
        expect(hiddenData.currentUser).toEqual({
          displayId: userNameFromUsername(users[0].username),
          rank: null,
        });
      }

      const invalidResponse = await fetch(`${baseUrl}/api/leaderboard?mode=invalid&difficulty=easy`);
      expect(invalidResponse.status).toBe(400);
      const unavailableResponse = await fetch(`${baseUrl}/api/leaderboard?mode=multi&difficulty=unknown`);
      expect(unavailableResponse.status).toBe(400);
    } finally {
      await db('match_records').whereIn('id', matchIds).del();
      await db('games').whereIn('user_id', userIds).del();
      await db('users').whereIn('id', userIds).del();
      await invalidateCached(...allLeaderboardCacheKeys());
    }
  });

  it('computes exact on-demand currentUser rank when outside the cached Top-100', async () => {
    const stamp = Date.now() + 1;
    const totalUsers = 103;
    const users = Array.from({ length: totalUsers }, (_, index) => ({
      username: `lb-topn-${stamp}-${index}`,
      password_hash: 'not-used',
      role: 'user',
      token_version: 0,
    }));
    const inserted = await db('users').insert(users).returning(['id', 'username']);
    const userIds = inserted.map((row: any) => Number(row.id));
    const [target] = await db('players').select('id').limit(1);

    // First 100 users get 2 wins / 2 games (winRate = 1.0).
    // User 100 gets 1 win / 1 game (winRate = 1.0) -> rank 101.
    // User 101 gets 1 win / 2 games (winRate = 0.5) -> rank 102.
    // User 102 gets 0 wins / 1 game (winRate = 0.0) -> rank 103.
    const gamesToInsert: any[] = [];
    for (let i = 0; i < 100; i++) {
      for (let g = 0; g < 2; g++) {
        gamesToInsert.push({
          session_id: `lb-topn-${stamp}-${i}-${g}`,
          user_id: userIds[i],
          target_player_id: Number(target.id),
          mode: 'beginner',
          guesses: '[]',
          status: 'won',
          guess_count: 1,
          finished_at: db.fn.now(),
        });
      }
    }
    gamesToInsert.push(
      {
        session_id: `lb-topn-${stamp}-100-0`,
        user_id: userIds[100],
        target_player_id: Number(target.id),
        mode: 'beginner',
        guesses: '[]',
        status: 'won',
        guess_count: 2,
        finished_at: db.fn.now(),
      },
      {
        session_id: `lb-topn-${stamp}-101-0`,
        user_id: userIds[101],
        target_player_id: Number(target.id),
        mode: 'beginner',
        guesses: '[]',
        status: 'won',
        guess_count: 2,
        finished_at: db.fn.now(),
      },
      {
        session_id: `lb-topn-${stamp}-101-1`,
        user_id: userIds[101],
        target_player_id: Number(target.id),
        mode: 'beginner',
        guesses: '[]',
        status: 'lost',
        guess_count: 8,
        finished_at: db.fn.now(),
      },
      {
        session_id: `lb-topn-${stamp}-102-0`,
        user_id: userIds[102],
        target_player_id: Number(target.id),
        mode: 'beginner',
        guesses: '[]',
        status: 'lost',
        guess_count: 8,
        finished_at: db.fn.now(),
      },
    );
    await db('games').insert(gamesToInsert);
    await invalidateCached(...allLeaderboardCacheKeys());

    try {
      const checkRank = async (index: number) => {
        const token = signToken({ id: userIds[index], token_version: 0 });
        const res = await fetch(`${baseUrl}/api/leaderboard?mode=single&difficulty=beginner`, {
          headers: { Cookie: `csgofriberg_session=${token}` },
        });
        expect(res.status).toBe(200);
        return res.json();
      };

      let aggregateQueries = 0;
      const trackAggregate = ({ sql }: { sql: string }) => {
        if (/\bas [`"]lb[`"]/.test(sql)) aggregateQueries++;
      };
      db.on('query', trackAggregate);
      const r100 = await checkRank(100).finally(() => db.off('query', trackAggregate));
      expect(aggregateQueries).toBe(1);
      db.on('query', trackAggregate);
      const repeated = await checkRank(100).finally(() => db.off('query', trackAggregate));
      expect(repeated.currentUser.rank).toBe(r100.currentUser.rank);
      expect(aggregateQueries).toBe(1);
      const r101 = await checkRank(101);
      const r102 = await checkRank(102);

      expect(r100.items).toHaveLength(50);
      expect(r100.currentUser.rank).toBeGreaterThanOrEqual(101);
      expect(r101.currentUser.rank).toBe(r100.currentUser.rank + 1);
      expect(r102.currentUser.rank).toBe(r101.currentUser.rank + 1);

      // Hidden user outside Top-100 must get rank: null.
      await db('users').where({ id: userIds[101] }).update({ leaderboard_hidden: true });
      const r101Hidden = await checkRank(101);
      expect(r101Hidden.currentUser.rank).toBeNull();
    } finally {
      await db('games').whereIn('user_id', userIds).del();
      await db('users').whereIn('id', userIds).del();
      await invalidateCached(...allLeaderboardCacheKeys());
    }
  });
});
