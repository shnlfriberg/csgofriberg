import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const originalUrl = vi.hoisted(() => {
  const url = process.env.DB_URL;
  if (!url?.includes('verification') || !url.endsWith('.sqlite3')) throw new Error('ISOLATED_DB_REQUIRED');
  process.env.DB_URL = url.slice(0, -8) + '.timeline-admin-events.sqlite3';
  return url;
});

import { db } from '../../../../server/src/db/knex';
import { ensureSchema } from '../../../../server/src/db/schema';
import { signToken } from '../../../../server/src/middleware/auth';
import { errorHandler } from '../../../../server/src/middleware/common';
import { changeCatalog, inspectManifest } from '../../server/catalog';
import { dailyDeck } from '../../server/games';
import { timelineAdmin } from '../../server/routes';
import type { SourceCard } from '../../server/rules';

const tiers: SourceCard['importance'][] = [
  'historical', 'historical', 'historical', 'historical', 'historical',
  'important', 'important', 'important', 'important', 'important', 'general', 'general', undefined, 'reference', undefined, 'routine',
];
const cards = tiers.map((importance, i): SourceCard => ({
  id: 'event/' + i, text_cn: '测试事件 ' + i, text_en: 'Fixture event ' + i,
  date: (2005 + i) + '-04-02', entities: ['Club'], category: 'team_event',
  news_url: null, band: 'normal', importance, importance_reason: '来源原始分级理由', ...(i === 12 ? { enabled: false } : {}),
}));
const fixture = inspectManifest({ format: 1, cards });
const pointer = () => db('timeline_catalog').where({ id: 1 }).first('version', 'revision');

describe('active timeline event administration', () => {
  let server: Server, base: string, admin: string, user: string;

  beforeAll(async () => {
    await ensureSchema();
    const users = await db('users').insert(['admin', 'user'].map(role => ({
      username: 'active_events_' + role, role, password_hash: 'fixture', token_version: 0,
    }))).returning(['id', 'token_version']);
    [admin, user] = users.map(u => 'csgofriberg_session=' + signToken(u));
    const app = express();
    app.use(express.json(), timelineAdmin, errorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/events';
  }, 30000);
  beforeEach(async () => {
    await changeCatalog(fixture.version, Number((await pointer()).revision), 'fixture', fixture);
  });
  afterAll(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
    await db.destroy();
    process.env.DB_URL = originalUrl;
  });

  function request(path = '', method = 'GET', payload?: unknown, cookie = admin) {
    return fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', cookie },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  }
  const pathOf = (id: string) => '/' + encodeURIComponent(id);

  it('authorizes all methods and returns a filtered, stable page across both languages', async () => {
    expect((await request('', 'GET', undefined, '')).status).toBe(401);
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      expect((await request(method === 'GET' ? '' : pathOf('event/1'), method, undefined, user)).status).toBe(403);
    }
    const query = new URLSearchParams({ q: '测试 CLUB', status: 'enabled', importance: 'historical', page: '2', pageSize: '2' });
    const result = await (await request('?' + query)).json();
    expect(result).toMatchObject({ version: fixture.version, total: 5, page: 2, pageSize: 2, playableCount: 13 });
    expect(result.items.map((r: { id: string }) => r.id)).toEqual(['event/2', 'event/1']);
    expect(await (await request('?importance=ungraded&status=disabled')).json()).toMatchObject({
      total: 1, items: [{ id: 'event/12', importance: null, enabled: false }],
    });
    expect((await request('?pageSize=101')).status).toBe(400);
  });

  it('publishes edits, enable/disable and deletion without changing earlier releases or a saved daily deck', async () => {
    const { revision } = await pointer();
    const saved = await dailyDeck(db, '2026-01-15', 'easy', 7);
    const id = saved.cards[0].sourceId;
    const url = pathOf(id);
    const noChange = await request(url, 'PATCH', { revision, enabled: true });
    expect(await noChange.json()).toEqual({ revision, version: fixture.version });
    const body = { revision, text_cn: '已校对的事件', text_en: 'Revised event', date: '2025-04-01', importance: 'routine', enabled: false };
    const edit = await request(url, 'PATCH', body);
    expect(edit.status).toBe(200);
    const edited = await edit.json();
    expect(edited.revision).toBe(revision + 1);
    const release = await db('timeline_releases').where({ version: edited.version }).first('payload');
    expect(JSON.parse(release.payload).cards.find((card: SourceCard) => card.id === id).importance_reason)
      .toMatch(/^管理员将此题的重要度从「(?:历史|重要)」调整为「日常」。$/u);
    const filtered = await (await request('?q=Revised&status=disabled&importance=routine')).json();
    expect(filtered).toMatchObject({ total: 1, playableCount: 12, items: [{ id, enabled: false, text_cn: body.text_cn, date: body.date }] });
    const stale = await request(url, 'DELETE', { revision });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'STALE_ROUND' });
    const enabled = await (await request(url, 'PATCH', { revision: edited.revision, enabled: true })).json();
    const removed = await request(url, 'DELETE', { revision: enabled.revision });
    expect(removed.status).toBe(200);
    expect((await (await request('?q=Revised')).json()).total).toBe(0);
    expect((await request(url, 'DELETE', { revision: (await removed.json()).revision })).status).toBe(404);
    const old = await db('timeline_releases').where({ version: fixture.version }).first('payload');
    expect(old.payload).toBe(fixture.payload);
    expect(await dailyDeck(db, '2026-01-15', 'easy', 7)).toEqual(saved);
  });

  it('rejects invalid inputs and rolls back every modification that breaks a difficulty', async () => {
    const revision = Number((await pointer()).revision);
    for (const patch of [{}, { id: 'renamed' }, { text_cn: '在 2020 年上榜' }, { date: '2025-02-29' }]) {
      expect((await request(pathOf('event/0'), 'PATCH', { revision, ...patch })).status).toBe(400);
    }
    const { revision: next } = await (await request(pathOf('event/0'), 'PATCH', { revision, enabled: false })).json();
    const before = await pointer();
    for (const [method, body] of [['PATCH', { enabled: false }], ['PATCH', { importance: 'reference' }], ['DELETE', {}]] as const) {
      const response = await request(pathOf('event/1'), method, { revision: next, ...body });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'GAME_VARIANT_UNAVAILABLE', unavailableByHand: { 7: ['easy'] } });
    }
    expect(await pointer()).toEqual(before);
  });

  it('commits only one of two concurrent updates based on the same revision', async () => {
    const { revision } = await pointer();
    const responses = await Promise.all(['event/0','event/1'].map(id =>
      request(pathOf(id), 'PATCH', { revision, enabled: false })));
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await pointer()).revision).toBe(revision + 1);
  });
});
