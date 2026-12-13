import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const originalUrl = vi.hoisted(() => {
  const url = process.env.DB_URL;
  if (!url?.includes('verification') || !url.endsWith('.sqlite3')) throw new Error('ISOLATED_DB_REQUIRED');
  process.env.DB_URL = url.slice(0, -8) + '.news-library.sqlite3';
  return url;
});

import { playableNewsCards } from '../../../server/catalog';
import { db } from '../../../../../server/src/db/knex';
import { ensureSchema } from '../../../../../server/src/db/schema';
import { assertDatabaseReady } from '../../../../../server/src/db/ready';
import { signToken } from '../../../../../server/src/middleware/auth';
import { errorHandler } from '../../../../../server/src/middleware/common';
import { timelineNewsAdmin } from '../../../server/news/routes';
import { NEWS_CHUNK_BYTES, type NewsRow } from '../../../server/news/library';
import knex from 'knex';
import { ensureNewsSchema, EMPTY_NEWS_VERSION } from '../../../server/news/schema';
import { importanceCounts } from '../../../server/news/importance';

function source(news_id: number, fields: Partial<NewsRow> = {}): NewsRow {
  return {
    news_id, url: 'https://www.hltv.org/news/' + news_id + '/fixture',
    original_title: 'Historical event ' + news_id, published_date: '2020-05-04',
    title_zh: '新闻标题 ' + news_id, event_key: 'event-' + news_id, event_zh: '事件描述 ' + news_id,
    event_date: null, kind: 'report', importance: 'general', importance_reason: '新闻事件演示',
    review_status: 'reviewed', origin: 'isolated-test', ...fields,
  };
}

it('upgrades a populated binary snapshot without changing its records or revision', async () => {
  const old = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  try {
    await ensureNewsSchema(old);
    for (const field of ['historical', 'routine', 'reference']) {
      await old.raw('alter table timeline_news_versions drop column ??', [field]);
    }
    await old.raw('drop index if exists timeline_news_rows_body_review');
    for (const field of ['body_review', 'body_review_reason', 'related_news_ids', 'occurrence_number', 'occurrence_scope']) {
      await old.raw('alter table timeline_news_rows drop column ??', [field]);
    }
    const version = '00000000-0000-4000-8000-000000000005';
    await old('timeline_news_versions').insert({ version, actor: 'legacy', status: 'published',
      base_revision: 0, created_at: 1, expires_at: 0, total: 2, important: 1 });
    await old('timeline_news_pointer').where({ id: 1 }).update({ version, revision: 7 });
    for (const item of [source(20), source(21, { importance: 'important' })]) {
      await old('timeline_news_rows').insert({ version, ...item, digest: 'legacy-' + item.news_id });
    }
    await ensureNewsSchema(old);
    await ensureNewsSchema(old);
    expect(await old('timeline_news_pointer').where({ id: 1 }).first()).toMatchObject({ version, revision: 7 });
    expect(importanceCounts(await old('timeline_news_versions').where({ version }).first())).toEqual(
      { historical: 0, important: 1, general: 1, routine: 0, reference: 0 });
    expect(await old('timeline_news_rows').where({ version }).orderBy('news_id').select('digest', 'body_review')).toEqual([
      { digest: 'legacy-20', body_review: null }, { digest: 'legacy-21', body_review: null },
    ]);
  } finally {
    await old.destroy();
  }
});

describe('versioned timeline news', () => {
  let server: Server;
  let base: string;
  let admin: string;
  let user: string;

  beforeAll(async () => {
    await ensureSchema();
    await ensureSchema();
    await assertDatabaseReady();
    const [adminRow, userRow] = await db('users').insert([
      { username: 'timeline_news_admin', password_hash: 'unused', role: 'admin', token_version: 0 },
      { username: 'timeline_news_user', password_hash: 'unused', role: 'user', token_version: 0 },
    ]).returning(['id', 'token_version']);
    admin = 'csgofriberg_session=' + signToken(adminRow);
    user = 'csgofriberg_session=' + signToken(userRow);
    const app = express();
    app.use('/api/admin/timeline-news', timelineNewsAdmin);
    app.use(errorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/admin/timeline-news';
  }, 30_000);

  afterAll(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
    }
    await db.destroy();
    process.env.DB_URL = originalUrl;
  });

  function req(path = '', method = 'GET', payload?: unknown, cookie = admin) {
    return fetch(base + path, {
      method, headers: { cookie, 'Content-Type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  }
  async function json(path: string, method = 'GET', payload?: unknown, status = 200) {
    const response = await req(path, method, payload);
    const data = await response.json();
    expect(response.status, JSON.stringify(data)).toBe(status);
    return data;
  }
  async function create(revision: number) {
    const { version } = await json('/imports', 'POST', { revision }, 201);
    return '/imports/' + version;
  }

  it('protects the library and validates bounded, retryable, owner-bound staging', async () => {
    expect((await req('', 'GET', undefined, '')).status).toBe(401);
    expect((await req('/facts', 'GET', undefined, '')).status).toBe(401);
    expect((await req('/facts', 'GET', undefined, user)).status).toBe(403);
    expect((await req('/facts?page=-1')).status).toBe(400);
    expect((await req('/facts?manual=INVALID')).status).toBe(400);
    expect((await req('/facts/review', 'PUT', {}, '')).status).toBe(401);
    expect((await req('/facts/review', 'PUT', {}, user)).status).toBe(403);
    expect((await req('/facts/review', 'PUT', {})).status).toBe(400);
    expect((await req('/imports', 'POST', { revision: 0 }, user)).status).toBe(403);
    expect(await json('')).toEqual({ version: EMPTY_NEWS_VERSION, revision: 0, total: 0, important: 0,
      tiers: { historical: 0, important: 0, general: 0, routine: 0, reference: 0 } });
    const staged = await create(0);
    await json(staged + '/chunks/1', 'PUT', { rows: [source(1)] }, 409);
    await json(staged + '/publish', 'POST', undefined, 409);
    await json(staged + '/chunks/0', 'PUT', { rows: [source(1, { url: 'https://www.hltv.org/news/2/wrong' })] }, 400);
    await json(staged + '/chunks/0', 'PUT', { rows: [source(1, { body_verified_at: '2026-11-27' })] }, 400);
    await json(staged + '/chunks/0', 'PUT', { rows: [source(1, { body_review: 'verified' })] }, 400);
    await json(staged + '/chunks/0', 'PUT', { rows: [source(1, { body_review: 'pending' })] }, 400);
    await json(staged + '/chunks/0', 'PUT', { rows: [source(1, { occurrence_number: 2 })] }, 400);
    await json(staged + '/chunks/0', 'PUT', { rows: [source(1, { related_news_ids: [1] })] }, 400);
    const huge = { rows: [source(1, { original_title: 'x'.repeat(NEWS_CHUNK_BYTES) })] };
    await json(staged + '/chunks/0', 'PUT', huge, 413);
    expect(await json(staged + '/chunks/0', 'PUT', { rows: [source(1)] })).toEqual({ nextChunk: 1, received: 1 });
    expect(await json(staged + '/chunks/0', 'PUT', { rows: [source(1)] })).toEqual({ nextChunk: 1, received: 1 });
    await json(staged + '/chunks/0', 'PUT', { rows: [source(1, { title_zh: '更新' })] }, 409);
    expect(await json(staged + '/chunks/1', 'PUT', { rows: [source(1), source(2)] }, 400))
      .toMatchObject({ code: 'NEWS_DUPLICATE_ID', news_id: 1 });
    await json(staged + '/preview', 'POST', { chunks: 2 }, 409);
    expect((await req(staged, 'DELETE')).status).toBe(204);
    expect(await json('/entries')).toMatchObject({ items: [] });
    const cards = await playableNewsCards(db);
    const [id, prompts] = [...cards.entries()][0];
    const version = (await json('')).version;
    await db('timeline_news_rows').insert({ version, ...source(id, { body_review: 'pending', body_review_reason: '核对来源' }), digest: 'queue' });
    try {
      expect(await json('/entries?scope=playable&bodyReview=pending')).toMatchObject({
        items: [{ news_id: id, cards: prompts, body_review_reason: '核对来源' }], hasMore: false,
      });
    } finally { await db('timeline_news_rows').where({ version, news_id: id }).delete(); }
  });

  it('preserves absent reports, shares event keys, rejects competing publishes and can roll back', async () => {
    const initial = await create(0);
    const original = [
      source(1, { event_key: 'shared', importance: 'important', event_date: '2020-05-02', original_title: '100% verified',
        body_evidence: '正文记载了决赛日期与获胜队伍。', body_verified_at: '2026-11-27' }),
      source(2, { event_key: 'shared', event_date: null, original_title: 'Second report' }),
    ];
    await json(initial + '/chunks/0', 'PUT', { rows: original });
    expect(await json(initial + '/preview', 'POST', { chunks: 1 })).toMatchObject({ added: 2, changed: 0, total: 2, important: 1 });
    expect(await json(initial + '/preview', 'POST', { chunks: 1 })).toMatchObject({ total: 2 });
    const first = await json(initial + '/publish', 'POST');
    expect(await json(initial + '/publish', 'POST')).toEqual(first);
    expect(await json('/entries?q=shared')).toMatchObject({ items: [original[1], original[0]] });
    expect(await json('/entries?q=%25&importance=important&from=2020-05-02&to=2020-05-02&dateField=event'))
      .toMatchObject({ items: [original[0]] });
    expect(await json('/entries?from=2020-05-02&to=2020-05-03')).toMatchObject({ items: [] });
    expect(await json('/entries?from=2020-05-02&dateField=event')).toMatchObject({ items: [original[0]] });

    const noChange = await create(first.revision);
    await json(noChange + '/chunks/0', 'PUT', { rows: [original[0]] });
    expect(await json(noChange + '/preview', 'POST', { chunks: 1 })).toMatchObject({ added: 0, changed: 0, total: 2 });
    expect(await json(noChange + '/publish', 'POST')).toEqual({ ...first, unchanged: true });

    const competing = await Promise.all([create(first.revision), create(first.revision)]);
    for (const [index, staged] of competing.entries()) {
      await json(staged + '/chunks/0', 'PUT', { rows: [{ ...original[0], title_zh: '变更 ' + index, importance: 'general' }, source(3)] });
      expect(await json(staged + '/preview', 'POST', { chunks: 1 })).toMatchObject({ added: 1, changed: 1, total: 3, important: 0 });
    }
    const results = await Promise.all(competing.map((staged) => req(staged + '/publish', 'POST')));
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const current = await results.find((result) => result.ok)!.json();
    expect(await results.find((result) => !result.ok)!.json()).toEqual({ code: 'STALE_ROUND' });
    const active = await json('/entries');
    expect(active.items).toHaveLength(3);
    expect(active.items.find((row: NewsRow) => row.news_id === 2)).toEqual(original[1]);
    expect(await json('/activate', 'POST', { version: first.version, revision: first.revision }, 409))
      .toEqual({ code: 'STALE_ROUND' });
    expect(await json('/activate', 'POST', { version: first.version, revision: current.revision }))
      .toMatchObject({ version: first.version, revision: current.revision + 1 });
    expect((await json('/entries')).items).toEqual([original[1], original[0]]);
    const res = await req('/export/' + current.version);
    expect(res.headers.get('content-type')).toContain('application/x-ndjson');
    expect((await res.text()).trim().split('\n').map((line) => JSON.parse(line)).map((row) => row.news_id))
      .toEqual([1, 2, 3]);
  }, 30_000);

  it('publishes and exports 32,000 reports over the 16 MiB import threshold', async () => {
    const existing = await json('');
    const staged = await create(existing.revision);
    const total = 32_000;
    const rowsPerChunk = 300;
    let bytes = 0;
    let chunks = 0;
    for (let from = 10_000; from < 10_000 + total; from += rowsPerChunk) {
      const rows = Array.from({ length: Math.min(rowsPerChunk, 10_000 + total - from) }, (_, n) =>
        source(from + n, {
          original_title: 'Archive event '.repeat(14) + (from + n),
          event_zh: '长期新闻记录。'.repeat(10), title_zh: '原文核对。'.repeat(8),
          event_date: n % 2 ? '2020-05-03' : null,
        }),
      );
      bytes += Buffer.byteLength(JSON.stringify({ rows }));
      await json(staged + '/chunks/' + chunks, 'PUT', { rows });
      chunks++;
    }
    expect(bytes).toBeGreaterThan(16 * 1024 * 1024);
    expect(await json(staged + '/preview', 'POST', { chunks })).toMatchObject({
      added: total, changed: 0, total: existing.total + total, important: existing.important,
    });
    const published = await json(staged + '/publish', 'POST');
    expect(await json('/entries?page=600')).toMatchObject({ version: published.version, hasMore: true });
    const response = await req('/export/' + published.version);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(Buffer.byteLength(text)).toBeGreaterThan(16 * 1024 * 1024);
    expect(text.split('\n')).toHaveLength(total + existing.total + 1);
    expect(text).toContain('"news_id":41999');
  }, 60_000);

  it('previews removals, publishes a replacement, and restores the previous snapshot', async () => {
    const base = await json('');
    const replacement = await json('/imports', 'POST', { revision: base.revision, mode: 'replace' }, 201);
    const path = '/imports/' + replacement.version;
    const [kept] = (await json('/entries')).items;
    await json(path + '/chunks/0', 'PUT', { rows: [kept] });
    expect(await json(path + '/preview', 'POST', { chunks: 1 })).toMatchObject({
      added: 0, changed: 0, removed: base.total - 1, total: 1, important: Number(kept.importance === 'important'),
    });
    expect((await json('')).total).toBe(base.total);
    const release = await json(path + '/publish', 'POST');
    expect((await json('/entries')).items).toEqual([kept]);
    await json('/activate', 'POST', { version: base.version, revision: release.revision });
    expect((await json('')).total).toBe(base.total);
  });

  it('counts five distinct tiers across replacements, incremental regrading, filters, retries and rollback', async () => {
    const base = await json('');
    const start = await json('/imports', 'POST', { revision: base.revision, mode: 'replace' }, 201);
    const path = '/imports/' + start.version;
    const levels = ['historical', 'important', 'general', 'routine', 'reference'] as const;
    const seed = levels.map((importance, i) => source(i + 1, { importance,
      ...(i === 0 ? { body_review: 'pending', body_review_reason: '核实是否已官宣',
        related_news_ids: [2], occurrence_number: 2, occurrence_scope: '选手被同一战队租借' } : {}) }));
    const oneEach = { historical: 1, important: 1, general: 1, routine: 1, reference: 1 };
    await json(path + '/chunks/0', 'PUT', { rows: seed });
    expect((await json(path + '/preview', 'POST', { chunks: 1 })).tiers).toEqual(oneEach);
    const first = await json(path + '/publish', 'POST');
    for (const row of seed) expect((await json('/entries?importance=' + row.importance)).items).toEqual([row]);
    expect((await json('/entries?bodyReview=pending&importance=historical')).items).toEqual([seed[0]]);
    expect((await json('/entries?scope=events')).items.map((row: {news_id: number}) => row.news_id).sort()).toEqual([1, 2, 3, 4]);
    const merge = await create(first.revision);
    await json(merge + '/chunks/0', 'PUT', { rows: [
      { ...seed[0], importance: 'routine' }, { ...seed[3], importance: 'reference' }, source(6, { importance: 'historical' }),
    ] });
    const next = { historical: 1, important: 1, general: 1, routine: 1, reference: 2 };
    for (let i = 0; i < 2; i++) expect((await json(merge + '/preview', 'POST', { chunks: 1 })).tiers).toEqual(next);
    const second = await json(merge + '/publish', 'POST');
    expect((await json('')).tiers).toEqual(next);
    await json('/activate', 'POST', { version: first.version, revision: second.revision });
    expect((await json('')).tiers).toEqual(oneEach);
  });
});
