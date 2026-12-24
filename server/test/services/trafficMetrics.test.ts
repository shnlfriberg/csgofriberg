import express from 'express';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from 'socket.io';
import { io as connect } from 'socket.io-client';
import { describe, expect, it, vi } from 'vitest';
import { recordHttpTraffic, recordMatchWait, recordSocketTraffic, trafficMetrics } from '../../src/services/trafficMetrics';
import { startGameMetrics } from '../../src/services/gameMetrics';

describe('traffic counters without retaining private content', () => {
  it('counts UTF-8 response bodies and normalizes request IDs', async () => {
    const app = express(); app.use(recordHttpTraffic);
    app.get('/api/test/:id', (_req, res) => res.send('你好'));
    const server = app.listen(0); await new Promise<void>(resolve => server.once('listening', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as any).port}/api/test/private-id`);
      expect(await response.text()).toBe('你好');
      const result = trafficMetrics();
      expect(result.http.routes['GET /api/test/:id']).toMatchObject({ requests: 1, bodyBytes: 6 });
      expect(JSON.stringify(result)).not.toMatch(/private-id|你好/);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  it('counts framing and each receiving connection rather than one logical emit', async () => {
    const server = http.createServer(), io = new Server(server, { transports: ['websocket'] });
    const stop = recordSocketTraffic(io);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const a = connect(base, { transports: ['websocket'], reconnection: false }), b = connect(base, { transports: ['websocket'], reconnection: false });
    try {
      await Promise.all([a, b].map(socket => new Promise<void>(resolve => socket.once('connect', resolve))));
      const received = Promise.all([a, b].map(socket => new Promise<void>(resolve => socket.once('private:test', () => resolve()))));
      io.emit('private:test', { hand: 'secret-synthetic-hand' }); await received;
      a.disconnect(); b.disconnect();
      await vi.waitFor(() => expect(trafficMetrics().websocket.active).toBe(0));
      const result = trafficMetrics();
      expect(result.websocket.sentBytes).toBeGreaterThan(100);
      expect(result.websocket.receivedBytes).toBeGreaterThan(0);
      expect(result.websocket.events['out:private:test']).toBe(2);
      expect(JSON.stringify(result)).not.toContain('secret-synthetic-hand');
    } finally { a.disconnect(); b.disconnect(); await new Promise<void>(resolve => io.close(() => resolve())); stop(); }
  });

  it('measures registered acknowledgements once and forwards all arguments without retaining payloads', async () => {
    const server = http.createServer();
    const io = new Server(server, { transports: ['websocket'] });
    const stop = recordSocketTraffic(io);
    io.on('connection', socket => {
      socket.on('game:play', (value, ack) => {
        ack('accepted', value);
        ack('ignored');
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const client = connect(`http://127.0.0.1:${(server.address() as any).port}`, { transports: ['websocket'], reconnection: false });
    try {
      client.emit('unregistered-private-name');
      const result = await new Promise(resolve => client.emit('game:play', 'hidden-card', (...args: unknown[]) => resolve(args)));
      expect(result).toEqual(['accepted', 'hidden-card']);
      const { websocket } = trafficMetrics();
      expect(websocket.events['in:unknown']).toBeGreaterThan(0);
      expect(websocket.acknowledgements['game:play'].requests).toBe(1);
      expect(websocket.acknowledgements['game:play'].histogram.reduce((sum, count) => sum + count)).toBe(1);
      expect(JSON.stringify(websocket)).not.toMatch(/unregistered-private-name|hidden-card/);
    } finally {
      client.disconnect();
      await new Promise<void>(resolve => io.close(() => resolve()));
      stop();
    }
  });

  it('publishes only aggregate presence and continues publishing local counters when Redis stalls', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'game-metrics-'));
    const file = join(directory, 'snapshot.json');
    const pool = { numUsed: () => 3, numFree: () => 4, numPendingAcquires: () => 2 };
    recordMatchWait('classic', undefined);
    recordMatchWait('classic', Date.now() - 1750);
    const presence = Promise.withResolvers<never>();
    const load = vi.fn().mockResolvedValueOnce({
      updatedAt: Date.now(), onlineUsers: 6, modes: { classicRooms: 2 }, ignored: 'private',
    }).mockReturnValue(presence.promise);
    vi.useFakeTimers();
    const roster = { entries: 2, bytes: 1234, hits: 3, builds: 4, coalesced: 1, evictions: 2, oversized: 0 };
    const stop = startGameMetrics(pool, load, file, [{ id: 'grid', cacheMetrics: () => ({ roster }) }]);
    try {
      const read = async () => JSON.parse(await readFile(file, 'utf8'));
      await vi.waitFor(async () => expect((await read()).presence).toEqual({
        updatedAt: expect.any(Number), onlineUsers: 6, modes: { classicRooms: 2 },
      }));
      await vi.advanceTimersByTimeAsync(33_000);
      await vi.waitFor(async () => expect((await read()).presence).toBeUndefined());
      await vi.advanceTimersByTimeAsync(30_000);
      await stop();
      presence.reject(new Error('offline'));
      const snapshot = await read();
      expect(snapshot.presence).toBeUndefined();
      expect(snapshot.pool).toEqual({ used: 3, free: 4, pending: 2 });
      expect(snapshot.caches).toEqual({ grid: { roster } });
      expect(snapshot.memory.heapLimitBytes).toBeGreaterThan(0);
      expect(snapshot.memory.oldSpaceUsedBytes).toBeGreaterThan(0);
      expect(snapshot.memory.heapUsedMb).toBe(snapshot.heapUsedMb);
      expect(snapshot.matchmaking.games.classic.requests).toBe(1);
      expect(snapshot.matchmaking.games.classic.totalMs).toBeGreaterThanOrEqual(1750);
      vi.advanceTimersByTime(60_000);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      await stop();
      vi.useRealTimers();
      await rm(directory, { force: true, recursive: true });
    }
  });
});
