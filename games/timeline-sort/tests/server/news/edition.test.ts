import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const originalUrl = vi.hoisted(() => {
  const url = process.env.DB_URL;
  if (!url?.includes('verification') || !url.endsWith('.sqlite3')) throw Error('ISOLATED_DB_REQUIRED');
  process.env.DB_URL = url.slice(0, -8) + '.timeline-edition.sqlite3';
  return url;
});

import { transaction } from '../../../../../server/src/db/transaction';
import { db } from '../../../../../server/src/db/knex';
import { ensureSchema } from '../../../../../server/src/db/schema';
import { inspectEdition, runEdition } from '../../../server/news/importCli';
import { newsLibraryInfo, type NewsRow } from '../../../server/news/library';
import { dailyDeck, start, submitIn } from '../../../server/games';
import { difficulties, handSizes } from '../../../server/rules';
import { replay } from '../../../server/stats';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'timeline-edition-'));
  await ensureSchema();
}, 30_000);
afterAll(async () => {
  process.env.DB_URL = originalUrl;
  await db.destroy();
  await rm(dir, { recursive: true, force: true });
});

it('binds both files and revisions, checks linked sources and commits both catalogs together', async () => {
  const { version: newsVersion, revision: newsRevision } = await newsLibraryInfo();
  const catalog = await db('timeline_catalog').where({ id: 1 }).first();
  const base = { newsVersion, newsRevision, cardRevision: Number(catalog.revision) };
  const newsFile = join(dir, 'news.jsonl');
  const cardFile = join(dir, 'cards.json');
  const sources: NewsRow[] = Array.from({ length: 100 }, (_, index) => ({
    news_id: index + 1, url: 'https://www.hltv.org/news/' + (index + 1) + '/fixture',
    original_title: 'An event', title_zh: '事件标题', event_zh: '比赛结果', kind: 'result',
    published_date: '2023-01-01', event_date: null, event_key: 'source-' + index,
    importance: 'general', importance_reason: '赛事进展', review_status: 'reviewed', origin: 'test',
  }));
  const cards = Array.from({ length: 5_100 }, (_, i) => {
    const source = sources[i % sources.length];
    return {
      id: 'fact-' + i, text_cn: '联赛决出冠军', text_en: 'The league crowns a champion',
      band: 'hard', date: (2000 + (i % 23)) + '-07-01', entities: [],
      category: 'team_event', news_url: source.url, news_source_id: source.news_id,
      importance: ['historical', 'important', 'general', 'routine'][i % 4],
      event_key: source.event_key,
    };
  });
  const writeNews = () => writeFile(newsFile, sources.map(source => JSON.stringify(source)).join('\n'));
  const manifest = JSON.stringify({ format: 1, cards });
  await writeFile(cardFile, manifest);
  sources[0].related_news_ids = [101];
  await writeNews();
  await expect(inspectEdition(newsFile, cardFile, base)).rejects.toThrow('missing related report: 101');
  sources[0].related_news_ids = [2];
  await writeNews();
  const before = await db('timeline_news_versions').select('version');
  const { report } = await inspectEdition(newsFile, cardFile, base);
  expect(await db('timeline_news_versions').select('version')).toEqual(before);
  expect(report.cards).toMatchObject({ total: 5_100, uniqueSources: 100, sourcesWithMultipleCards: 100 });

  await writeFile(cardFile, manifest + '\n');
  await expect(runEdition(newsFile, cardFile, base, report.receipt)).rejects.toThrow('preview receipt');
  await writeFile(cardFile, manifest);
  sources[0].event_zh = '赛事开幕';
  await writeNews();
  await expect(runEdition(newsFile, cardFile, base, report.receipt)).rejects.toThrow('preview receipt');
  sources[0].event_zh = '比赛结果';
  await writeNews();
  await expect(runEdition(newsFile, cardFile, { ...base, cardRevision: base.cardRevision + 1 }, report.receipt))
    .rejects.toThrow('revision changed');
  await expect(runEdition(newsFile, cardFile, { ...base, newsRevision: base.newsRevision + 1 }, report.receipt))
    .rejects.toThrow('revision changed');
  const owner = { key: 'g:' + randomUUID(), name: 'Guest', userId: null, guestKey: null };
  const oldGame = await start(owner, 'normal', 'practice');
  const result = await transaction(trx => submitIn(trx, oldGame.gameId, owner, 'practice', {
    order: oldGame.cards.map(card => card.key), requestId: randomUUID(),
  }));
  const oldDaily = await dailyDeck(db, '2026-01-01', 'hard');
  await db.raw("CREATE TRIGGER fail_edition BEFORE UPDATE ON timeline_catalog BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  try {
    await expect(runEdition(newsFile, cardFile, base, report.receipt)).rejects.toThrow('fixture failure');
    expect((await newsLibraryInfo()).version).toEqual(newsVersion);
    expect(await db('timeline_news_versions').select('version')).toEqual(before);
    expect(await db('timeline_releases').where({ version: report.cards.version }).first()).toBeUndefined();
  } finally {
    await db.raw('DROP TRIGGER fail_edition');
  }

  const published = await runEdition(newsFile, cardFile, base, report.receipt);
  expect(published).toMatchObject({ published: {
    news: { revision: base.newsRevision + 1 }, cards: { version: report.cards.version, revision: base.cardRevision + 1 },
  } });
  expect(await dailyDeck(db, '2026-01-01', 'hard')).toEqual(oldDaily);
  expect(await replay(owner.key, oldGame.gameId)).toMatchObject({ release: catalog.version, result: result.result });
  for (const hand of handSizes) for (const mode of difficulties) {
    const game = await start(owner, mode, 'practice', hand);
    expect(game.release).toBe(report.cards.version);
    expect(game.cards).toHaveLength(hand);
  }
}, 45_000);
