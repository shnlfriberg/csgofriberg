import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/knex';
import { initDb } from '../../src/db/init';
import { initRedis, sanitizeRedisUrl } from '../../src/redis';
import { initPlayerCache } from '../../src/services/playerCache';
import { signToken } from '../../src/middleware/auth';
import { errorHandler } from '../../src/middleware/common';
import adminRoutes from '../../src/routes/admin';
import playerRoutes from '../../src/routes/players';
import { gridPlayerList, invalidateCatalogVersion } from '../../../games/grid/server/playerList';
import { normalizeAccountGameMode } from '../../src/controllers/admin/accounts';

describe('T03 reliability, log hygiene, gridRoster cache & relay2v2', () => {
  let server: http.Server;
  let baseUrl: string;
  let adminUserId = 0;
  let targetUserId = 0;
  let guestAccountId = 0;
  let guestKey = '';
  let relay2v2MatchId = 0;
  const createdRosterHashes: string[] = [];

  beforeAll(async () => {
    await initDb();
    await initRedis();
    await initPlayerCache();

    const stamp = Date.now();
    const [adminRow] = await db('users').insert({
      username: `t03-admin-${stamp}`,
      display_id: `A${String(stamp).slice(-4)}`,
      password_hash: 'unused',
      role: 'admin',
      token_version: 0,
    }).returning('id');
    adminUserId = Number(typeof adminRow === 'object' ? adminRow.id : adminRow);

    const [userRow] = await db('users').insert({
      username: `t03-user-${stamp}`,
      display_id: `U${String(stamp).slice(-4)}`,
      password_hash: 'unused',
      role: 'user',
      token_version: 0,
    }).returning('id');
    targetUserId = Number(typeof userRow === 'object' ? userRow.id : userRow);

    guestKey = `t03-guest-${stamp}`;
    const [guestRow] = await db('guest_accounts').insert({
      guest_key: guestKey,
      guest_key_hash: createHash('sha256').update(guestKey).digest('hex'),
      display_id: `访客#T${String(stamp).slice(-4)}`,
    }).returning('id');
    guestAccountId = Number(typeof guestRow === 'object' ? guestRow.id : guestRow);

    const [matchRow] = await db('match_records').insert({
      room_id: `t03-r2v2-${stamp}`,
      db_type: 'easy',
      bo_type: 3,
      game_mode: 'relay2v2',
      total_rounds: 3,
      relay_solved_rounds: 2,
      replay: '[]',
    }).returning('id');
    relay2v2MatchId = Number(typeof matchRow === 'object' ? matchRow.id : matchRow);

    await db('match_players').insert([
      {
        match_id: relay2v2MatchId,
        user_id: targetUserId,
        player_key: `u:${targetUserId}`,
        player_name: `t03-user-${stamp}`,
        team: 'a',
        score: 2,
        is_winner: true,
      },
      {
        match_id: relay2v2MatchId,
        user_id: null,
        player_key: `g:${guestKey}`,
        player_name: `访客#T${String(stamp).slice(-4)}`,
        team: 'b',
        score: 1,
        is_winner: false,
      },
    ]);

    const app = express();
    app.use('/api/admin', adminRoutes);
    app.use('/api/players', playerRoutes);
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (createdRosterHashes.length) {
      await db('grid_rosters').whereIn('hash', createdRosterHashes).del();
    }
    if (relay2v2MatchId) await db('match_records').where({ id: relay2v2MatchId }).del();
    if (guestAccountId) await db('guest_accounts').where({ id: guestAccountId }).del();
    if (targetUserId) await db('users').where({ id: targetUserId }).del();
    if (adminUserId) await db('users').where({ id: adminUserId }).del();
    invalidateCatalogVersion();
  });

  it('sanitizes credentials from Redis URLs before logging', () => {
    expect(sanitizeRedisUrl('redis://default:supersecret@127.0.0.1:6379/15')).toBe('redis://127.0.0.1:6379/15');
    expect(sanitizeRedisUrl('rediss://:onlypass@redis.internal:6380/2')).toBe('rediss://redis.internal:6380/2');
    expect(sanitizeRedisUrl('redis://127.0.0.1:6379/0')).toBe('redis://127.0.0.1:6379/0');
    expect(sanitizeRedisUrl('not-a-valid-url')).toBe('<invalid-redis-url>');
  });

  it('preserves relay2v2 in account history for both users and guests', async () => {
    expect(normalizeAccountGameMode('relay2v2')).toBe('relay2v2');
    expect(normalizeAccountGameMode('relay')).toBe('relay');
    expect(normalizeAccountGameMode('classic')).toBe('classic');
    expect(normalizeAccountGameMode('unknown')).toBe('classic');

    const adminCookie = `csgofriberg_session=${signToken({ id: adminUserId, token_version: 0 })}`;

    const userRes = await fetch(`${baseUrl}/api/admin/users/${targetUserId}/games?type=multi&page=1&pageSize=10`, {
      headers: { Cookie: adminCookie },
    });
    expect(userRes.status).toBe(200);
    expect(userRes.headers.get('cache-control')).toBe('no-store');
    const userData = await userRes.json();
    const userItem = userData.items.find((item: any) => item.id === relay2v2MatchId);
    expect(userItem).toMatchObject({ gameMode: 'relay2v2', result: 'won' });

    const guestRes = await fetch(`${baseUrl}/api/admin/guests/${guestAccountId}/games?type=multi&page=1&pageSize=10`, {
      headers: { Cookie: adminCookie },
    });
    expect(guestRes.status).toBe(200);
    expect(guestRes.headers.get('cache-control')).toBe('no-store');
    const guestData = await guestRes.json();
    const guestItem = guestData.items.find((item: any) => item.id === relay2v2MatchId);
    expect(guestItem).toMatchObject({ gameMode: 'relay2v2', result: 'lost' });

    // Also verify /api/admin/runtime endpoint is available to admins with no-store.
    const runtimeRes = await fetch(`${baseUrl}/api/admin/runtime`, {
      headers: { Cookie: adminCookie },
    });
    expect(runtimeRes.status).toBe(200);
    expect(runtimeRes.headers.get('cache-control')).toBe('no-store');
    const runtimeData = await runtimeRes.json();
    expect(runtimeData).toMatchObject({
      eventLoop: expect.any(Object),
      memory: expect.any(Object),
      sampledAt: expect.any(Number),
    });
  });

  it('caches serialized gridRoster Buffer, serves ETag/304, and invalidates on catalog version change', async () => {
    const hash = createHash('sha256').update(`t03-roster-${Date.now()}`).digest('hex');
    createdRosterHashes.push(hash);
    const payload = {
      people: [
        { id: 100001, nickname: 'CachePlayerA', portrait: 'a'.repeat(64) },
        { id: 100002, nickname: 'CachePlayerB' },
      ],
    };
    await db('grid_rosters').insert({ hash, payload: JSON.stringify(payload) });
    invalidateCatalogVersion();

    const first = await gridPlayerList(hash);
    const second = await gridPlayerList(hash);
    expect(Buffer.isBuffer(first.body)).toBe(true);
    expect(second.body).toBe(first.body);
    expect(JSON.parse(first.body.toString('utf8'))).toEqual({
      version: first.version,
      players: first.players,
    });

    // HTTP route returns exact serialized body + ETag + 304 Not Modified.
    const httpFirst = await fetch(`${baseUrl}/api/players/list?gridRoster=${hash}`);
    expect(httpFirst.status).toBe(200);
    const etag = httpFirst.headers.get('etag');
    expect(etag).toBe(`"players-${first.version}"`);
    expect(httpFirst.headers.get('x-player-list-version')).toBe(first.version);
    expect(await httpFirst.json()).toEqual({
      version: first.version,
      players: [
        { id: 100001, nickname: 'CachePlayerA', hasPhoto: true },
        { id: 100002, nickname: 'CachePlayerB', hasPhoto: false },
      ],
    });

    // Use node:http so WHATWG fetch does not auto-inject `Cache-Control: no-cache` on manual If-None-Match.
    const status304 = await new Promise<number>((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/api/players/list?gridRoster=${hash}`,
        { headers: { 'If-None-Match': etag! } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
    });
    expect(status304).toBe(304);

    // Invalidating catalog version clears the serialized cache and rebuilds a fresh Buffer.
    invalidateCatalogVersion();
    const afterInvalidate = await gridPlayerList(hash);
    expect(afterInvalidate.body).not.toBe(first.body);
    expect(afterInvalidate.body.equals(first.body)).toBe(true);
  });
});
