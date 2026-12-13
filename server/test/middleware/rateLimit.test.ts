import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { initRedis, redis } from '../../src/redis';
import { rateLimit, releaseRateLimit, reserveRateLimit } from '../../src/middleware/rateLimit';

describe('rate limit reservations', () => {
  const name = `email-send-test-${Date.now()}`;
  const identity = `u:${Date.now()}`;
  const reservationKeys = new Set<string>();

  beforeAll(async () => {
    await initRedis();
  });

  afterEach(async () => {
    if (reservationKeys.size) await redis()?.del([...reservationKeys]);
    reservationKeys.clear();
  });

  it('allows a released send quota to be reserved again', async () => {
    const first = await reserveRateLimit(name, identity, 1, 3600);
    expect(first).not.toBeNull();
    reservationKeys.add(first!.key);

    await expect(reserveRateLimit(name, identity, 1, 3600)).resolves.toBeNull();
    await releaseRateLimit(first!);

    const retried = await reserveRateLimit(name, identity, 1, 3600);
    expect(retried).not.toBeNull();
    reservationKeys.add(retried!.key);
    await releaseRateLimit(retried!);
  });

  it('sets Retry-After header on 429 RATE_LIMITED responses', async () => {
    const app = express();
    app.get(
      '/limited',
      rateLimit({
        name: `retry-after-test-${Date.now()}`,
        limit: 1,
        windowSeconds: 45,
        key: () => 'fixed-client',
      }),
      (_req, res) => res.json({ ok: true }),
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const first = await fetch(`${base}/limited`);
      expect(first.status).toBe(200);
      const second = await fetch(`${base}/limited`);
      expect(second.status).toBe(429);
      expect(second.headers.get('retry-after')).toBe('45');
      expect(await second.json()).toEqual({ code: 'RATE_LIMITED' });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });
});
