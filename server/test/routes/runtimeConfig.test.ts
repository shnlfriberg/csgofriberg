import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RuntimeConfigResponse } from '@friberg/shared-core';
import { initDb } from '../../src/db/init';
import { db } from '../../src/db/knex';
import { initRedis } from '../../src/redis';
import { config } from '../../src/config';
import { signToken } from '../../src/middleware/auth';
import { errorHandler } from '../../src/middleware/common';
import { invalidateCached } from '../../src/services/queryCache';
import runtimeConfigRouter, { RUNTIME_CONFIG_MODES_CACHE_KEY } from '../../src/routes/runtimeConfig';
import { timelineAdmin } from '../../../games/timeline-sort/server/routes';
import { configureScenes } from '../../../games/card-link/server/operations';

describe('GET /api/runtime-config', () => {
  let server: http.Server;
  let base: string;
  let adminUser: { id: number; username: string; role: string };
  let originalTimeline: Record<string, unknown> | undefined;
  let originalCard: Record<string, unknown> | undefined;
  const originalLocationSubmissions = config.locationSubmissionsEnabled;
  const originalLeaderboard = config.showLeaderboard;
  const originalGeeTest = { ...config.geetest };

  async function getRuntimeConfig(): Promise<{ res: Response; body: RuntimeConfigResponse }> {
    const res = await fetch(`${base}/api/runtime-config`);
    const body = (await res.json()) as RuntimeConfigResponse;
    return { res, body };
  }

  beforeAll(async () => {
    await initDb();
    await initRedis();
    await invalidateCached(RUNTIME_CONFIG_MODES_CACHE_KEY, 'card:config:v1', 'timeline:info:v1');

    originalTimeline = await db('timeline_catalog').where({ id: 1 }).first();
    originalCard = await db('card_catalog').where({ id: 1 }).first();

    const [created] = await db('users')
      .insert({
        username: `rtcfg-${randomUUID().slice(0, 10)}`,
        password_hash: 'unused',
        role: 'admin',
        email: `${randomUUID()}@example.invalid`,
        email_verified_at: new Date(),
      })
      .returning('*');
    adminUser = { id: Number(created.id), username: created.username, role: created.role };

    const app = express();
    app.use(express.json());
    app.use('/api/runtime-config', runtimeConfigRouter);
    app.use('/api/admin/timeline-sort', timelineAdmin);
    app.use(errorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    config.locationSubmissionsEnabled = originalLocationSubmissions;
    config.showLeaderboard = originalLeaderboard;
    config.geetest.enabled = originalGeeTest.enabled;
    config.geetest.captchaId = originalGeeTest.captchaId;

    if (originalTimeline) {
      await db('timeline_catalog').where({ id: 1 }).update({
        entry_enabled: originalTimeline.entry_enabled,
        games_enabled: originalTimeline.games_enabled,
        revision: originalTimeline.revision,
      });
    }
    if (originalCard) {
      await db('card_catalog').where({ id: 1 }).update({
        enabled: originalCard.enabled,
        graph_version: originalCard.graph_version,
        practice_enabled: originalCard.practice_enabled,
        daily_enabled: originalCard.daily_enabled,
        friend_enabled: originalCard.friend_enabled,
        ranked_enabled: originalCard.ranked_enabled,
      });
    }
    if (adminUser) {
      await db('card_admin_events').where({ actor: adminUser.id }).delete();
      await db('users').where({ id: adminUser.id }).delete();
    }
    await invalidateCached(RUNTIME_CONFIG_MODES_CACHE_KEY, 'card:config:v1', 'timeline:info:v1');

    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns unified locationSubmissions, geetest, features.leaderboard, and modes snapshot with no-store', async () => {
    config.locationSubmissionsEnabled = true;
    config.showLeaderboard = false;
    config.geetest.enabled = true;
    config.geetest.captchaId = 'captcha-test-id';

    const { res, body } = await getRuntimeConfig();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(body.locationSubmissions).toEqual({ enabled: true });
    expect(body.geetest).toEqual({ enabled: true, captchaId: 'captcha-test-id' });
    expect(body.features).toEqual({ leaderboard: false });
    expect(body.modes.leaderboard).toBe(false);
    expect(body.modes.locationSubmissions).toBe(true);
    expect(typeof body.modes.timeline.entry).toBe('boolean');
    expect(typeof body.modes.timeline.newGames).toBe('boolean');
    expect(typeof body.modes.cardLink.enabled).toBe('boolean');
    expect(body.modes.cardLink.scenes).toEqual({
      practice: expect.any(Boolean),
      daily: expect.any(Boolean),
      friend: expect.any(Boolean),
      ranked: expect.any(Boolean),
    });

    config.geetest.enabled = false;
    const disabledGeeTest = await getRuntimeConfig();
    expect(disabledGeeTest.body.geetest).toEqual({ enabled: false });
    expect('captchaId' in disabledGeeTest.body.geetest).toBe(false);
  });

  it('invalidates cached modes immediately when timeline settings are updated', async () => {
    const before = await db('timeline_catalog').where({ id: 1 }).first('revision', 'entry_enabled', 'games_enabled');
    expect(before).toBeTruthy();

    // Warm the runtime-config modes cache
    const initial = await getRuntimeConfig();
    expect(initial.body.modes.timeline).toEqual({
      entry: Boolean(before.entry_enabled),
      newGames: Boolean(before.games_enabled),
    });

    const nextEntry = !Boolean(before.entry_enabled);
    const nextNewGames = !Boolean(before.games_enabled);
    const cookie = `csgofriberg_session=${signToken(adminUser)}`;
    const updateRes = await fetch(`${base}/api/admin/timeline-sort/settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
      },
      body: JSON.stringify({
        entry: nextEntry,
        newGames: nextNewGames,
        revision: Number(before.revision),
      }),
    });
    expect(updateRes.status).toBe(200);

    const after = await getRuntimeConfig();
    expect(after.body.modes.timeline).toEqual({
      entry: nextEntry,
      newGames: nextNewGames,
    });
  });

  it('invalidates cached modes immediately when card-link scenes are configured', async () => {
    // Ensure graph_version is populated so enabled toggle reflects accurately
    await db('card_catalog').where({ id: 1 }).update({
      graph_version: 'test-graph-v1',
      enabled: true,
      practice_enabled: true,
      daily_enabled: true,
      friend_enabled: true,
      ranked_enabled: true,
    });
    await invalidateCached('card:config:v1', RUNTIME_CONFIG_MODES_CACHE_KEY);

    // Warm the runtime-config modes cache
    const warmed = await getRuntimeConfig();
    expect(warmed.body.modes.cardLink).toEqual({
      enabled: true,
      scenes: { practice: true, daily: true, friend: true, ranked: true },
    });

    await configureScenes(
      { enabled: false, scenes: { daily: false, ranked: false } },
      adminUser.id,
    );

    const updated = await getRuntimeConfig();
    expect(updated.body.modes.cardLink).toEqual({
      enabled: false,
      scenes: { practice: true, daily: false, friend: true, ranked: false },
    });
  });
});
