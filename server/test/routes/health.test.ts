import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import buildInfo from '../../src/generated/buildInfo.json';
import healthRoutes from '../../src/routes/health';

const state = vi.hoisted(() => ({
  redisAvailable: true,
  redisRequired: false,
  redisPingOk: true,
  dbOk: true,
  isAdmin: false,
  hasAuthCookie: false,
}));

vi.mock('../../src/config', () => ({
  config: {
    get showLeaderboard() { return false; },
    get redisRequired() { return state.redisRequired; },
  },
}));
vi.mock('../../src/redis', () => ({
  isRedisAvailable: () => state.redisAvailable,
  redis: () => (state.redisAvailable
    ? {
        ping: async () => {
          if (!state.redisPingOk) throw new Error('REDIS_PING_FAILED');
          return 'PONG';
        },
      }
    : null),
  redisKey: (key: string) => `test:${key}`,
  evalCommandScript: async () => 1,
}));
vi.mock('../../src/db/knex', () => ({
  db: {
    raw: async () => {
      if (!state.dbOk) throw new Error('DB_DOWN');
      return [{ '?column?': 1 }];
    },
  },
}));
vi.mock('../../src/middleware/auth', () => ({
  hasAuthSessionCookie: () => state.hasAuthCookie,
  authenticateCookie: async () => (state.isAdmin ? { id: 1, role: 'admin' } : null),
}));
vi.mock('../../src/services/runtimeMonitor', () => ({
  getRuntimeSnapshot: () => ({ instance: 'fixture' }),
}));

async function withServer(run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use('/api/health', healthRoutes);
  app.use((_req, res) => { res.sendStatus(401); });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
}

describe('health & readiness endpoints', () => {
  beforeEach(() => {
    state.redisAvailable = true;
    state.redisRequired = false;
    state.redisPingOk = true;
    state.dbOk = true;
    state.isAdmin = false;
    state.hasAuthCookie = false;
  });

  it.each([true, false])('omits internal runtime telemetry and commit/dirty fields for public callers (Redis %s)', async (available) => {
    state.redisAvailable = available;
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/health`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.json();
      expect(body).toEqual({
        ok: true,
        redis: available ? 'up' : 'degraded',
        features: { leaderboard: false },
        version: {
          version: buildInfo.version,
          builtAt: buildInfo.builtAt,
          source: buildInfo.source,
          releaseTag: buildInfo.releaseTag,
        },
      });
      expect(body.runtime).toBeUndefined();
      expect(body.version.gitCommit).toBeUndefined();
      expect(body.version.dirty).toBeUndefined();
    });
  });

  it('includes full buildInfo and runtime snapshot for authenticated admin callers', async () => {
    state.hasAuthCookie = true;
    state.isAdmin = true;
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/health`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        ok: true,
        redis: 'up',
        features: { leaderboard: false },
        runtime: { instance: 'fixture' },
        version: buildInfo,
      });
    });
  });

  it('serves /api/health/live with 200 { ok: true }', async () => {
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/health/live`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ ok: true });
    });
  });

  it('serves /api/health/ready and returns 503 when DB or required Redis is unhealthy', async () => {
    await withServer(async (baseUrl) => {
      const healthy = await fetch(`${baseUrl}/api/health/ready`);
      expect(healthy.status).toBe(200);
      expect(await healthy.json()).toEqual({ ok: true, db: 'up', redis: 'up' });

      state.dbOk = false;
      const dbDown = await fetch(`${baseUrl}/api/health/ready`);
      expect(dbDown.status).toBe(503);
      expect(await dbDown.json()).toEqual({ ok: false, db: 'down', redis: 'up' });

      state.dbOk = true;
      state.redisRequired = true;
      state.redisAvailable = false;
      const redisMissing = await fetch(`${baseUrl}/api/health/ready`);
      expect(redisMissing.status).toBe(503);
      expect(await redisMissing.json()).toEqual({ ok: false, db: 'up', redis: 'down' });

      state.redisAvailable = true;
      state.redisPingOk = false;
      const redisPingFail = await fetch(`${baseUrl}/api/health/ready`);
      expect(redisPingFail.status).toBe(503);
      expect(await redisPingFail.json()).toEqual({ ok: false, db: 'up', redis: 'down' });
    });
  });
});
