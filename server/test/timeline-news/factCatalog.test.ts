import { copyFileSync, existsSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { factCatalogPage, openFactCatalog, setFactReview } from '../../src/timeline-news/factCatalog';

const folder = mkdtempSync(path.join(tmpdir(), 'timeline-editorial-test-'));
const filename = path.join(folder, 'facts.sqlite3');
const reviewFile = path.join(folder, 'manual.sqlite3');

beforeAll(() => {
  vi.stubEnv('TIMELINE_FACT_CATALOG_PATH', filename);
  vi.stubEnv('TIMELINE_FACT_REVIEW_PATH', reviewFile);
  const db = new DatabaseSync(filename);
  try {
    db.exec(`
      CREATE TABLE sources(news_id INTEGER PRIMARY KEY, published_date, url, original_title, source_zh,
        topic, disposition, reason, origin_set, known_event_date, body_review, body_evidence);
      CREATE TABLE facts(fact_id TEXT PRIMARY KEY, topic, disposition, fact_zh, fact_en, sort_date,
        date_basis, evidence, editorial_note);
      CREATE TABLE fact_sources(fact_id,news_id,role);
      INSERT INTO facts VALUES ('f7','赛事','新增双语候选','确认晋级','Confirmed result','2020-01-01','report','报道','按报道日期');
      INSERT INTO fact_sources VALUES ('f7',7,'主来源'),('f7',8,'关联报道');
    `);
    const insert = db.prepare(`INSERT INTO sources VALUES (?, '2020-01-01', 'https://www.hltv.org/', ?,
      null, '组织', '待核正文', '核对原文','活动库',null,null,null)`);
    for (let i = 1; i <= 28; i++) insert.run(i, 'Source ' + i);
  } finally {
    db.close();
  }
});
afterAll(() => {
  vi.unstubAllEnvs();
  unlinkSync(filename);
  if (existsSync(reviewFile)) unlinkSync(reviewFile);
  const copy = path.join(folder, 'regenerated.sqlite3');
  if (existsSync(copy)) unlinkSync(copy);
  rmdirSync(folder);
});

it('opens only existing snapshots read-only and includes reports without facts in stable pages', async () => {
  const missing = path.join(folder, 'missing.sqlite3');
  expect(openFactCatalog(missing)).toBeNull();
  expect(existsSync(missing)).toBe(false);
  const db = openFactCatalog(filename)!;
  try { expect(() => db.exec('DELETE FROM sources')).toThrow(); } finally { db.close(); }
  const result = await factCatalogPage({});
  expect(result.available).toBe(true);
  if (!result.available) throw new Error('snapshot missing');
  expect(result.summary).toEqual({ sources: 28, facts: 1, lastDate: '2020-01-01' });
  expect(result.items).toHaveLength(25);
  expect(result.items[0]).toMatchObject({ news_id: 28, facts: [] });
  expect(result.hasMore).toBe(true);
  expect(await factCatalogPage({ page: 2 })).toMatchObject({
    hasMore: false, items: [{ news_id: 3 }, { news_id: 2 }, { news_id: 1 }],
  });
});

it('matches fact text and classifications, including companion sources and literal special characters', async () => {
  const result = await factCatalogPage({ topic: '赛事', disposition: '新增双语候选', q: 'RESULT' });
  expect(result).toMatchObject({
    topics: expect.arrayContaining(['组织','赛事']), hasMore: false,
    items: [{ news_id: 8, facts: [{ role: '关联报道' }] }, { news_id: 7, facts: [{ role: '主来源' }] }],
  });
  expect(await factCatalogPage({ q: '%' })).toMatchObject({ items: [] });
  expect(await factCatalogPage({ q: '#13' })).toMatchObject({ items: [{ news_id: 13 }] });
  expect(await factCatalogPage({ rating: 'historical' })).toMatchObject({ items: [], ratings: [] });
  const db = new DatabaseSync(filename);
  try {
    db.exec(`CREATE TABLE reviews(fact_id TEXT PRIMARY KEY,prior_importance,reviewed_importance,reason,evidence_level,fact_verdict);
      INSERT INTO reviews VALUES ('f7','general','historical','国际影响','标题','已确认');`);
  } finally { db.close(); }
  expect(await factCatalogPage({ topic:'赛事', rating: 'historical', q:'#7' })).toMatchObject({
    ratings:['historical'], items:[{news_id:7,facts:[{reviewed_importance:'historical',review_reason:'国际影响'}]}],
  });
  expect(await factCatalogPage({ topic:'组织', rating:'historical' })).toMatchObject({items:[]});
});

it('retains decisions on identical regenerated content, invalidates revised evidence and detects racing reviewers and resets', async () => {
  async function view() {
    const result = await factCatalogPage({ q:'#7' });
    if (!result.available) throw new Error('missing snapshot');
    return result.items[0].facts[0].manual;
  }
  const initial = await view();
  expect(initial).toMatchObject({ revision:0, decision:'pending' });
  const input = { factId:'f7', fingerprint:initial.fingerprint, revision:0, decision:'approved' as const };
  expect(await setFactReview({ ...input, factId:'missing' }, 'admin:1')).toEqual({ ok:false, status:404 });
  const races = await Promise.all([setFactReview(input, 'admin:1'), setFactReview(input, 'admin:2')]);
  expect(races).toEqual(expect.arrayContaining([{ ok:true }, { ok:false, status:409 }]));
  const replacement = path.join(folder, 'regenerated.sqlite3');
  copyFileSync(filename, replacement);
  vi.stubEnv('TIMELINE_FACT_CATALOG_PATH', replacement);
  expect(await view()).toMatchObject({ revision:1, decision:'approved', fingerprint:initial.fingerprint });
  expect(await factCatalogPage({ manual:'approved' })).toMatchObject({ items:[{ news_id:8 },{ news_id:7 }] });
  expect(await factCatalogPage({ manual:'pending' })).toMatchObject({ items:[] });
  const db = new DatabaseSync(replacement);
  try { db.prepare('UPDATE sources SET body_evidence=? WHERE news_id=8').run('更正关联报道'); } finally { db.close(); }
  const revised = await view();
  expect(revised).toMatchObject({ decision:'pending', revision:1 });
  expect(revised.fingerprint).not.toBe(initial.fingerprint);
  expect(await factCatalogPage({ manual:'approved' })).toMatchObject({ items:[] });
  expect(await factCatalogPage({ manual:'pending' })).toMatchObject({ items:[{ news_id:8 },{ news_id:7 }] });
  expect(await setFactReview({ ...input, revision:1 }, 'admin:3')).toEqual({ ok:false, status:409 });
  const current = { ...input, fingerprint:revised.fingerprint };
  expect(await setFactReview({ ...current, revision:1, decision:'returned' }, 'admin:3')).toEqual({ ok:true });
  expect(await factCatalogPage({ manual:'returned', topic:'赛事' })).toMatchObject({ items:[{ news_id:8 },{ news_id:7 }] });
  expect(await setFactReview({ ...current, revision:2, decision:'pending' }, 'admin:3')).toEqual({ ok:true });
  expect(await view()).toMatchObject({ decision:'pending', revision:3 });
  expect(await setFactReview({ ...current, revision:1 }, 'admin:2')).toEqual({ ok:false, status:409 });
});

it('puts the report’s own fact before earlier background events and includes the rating of reports without a fact', async () => {
  vi.stubEnv('TIMELINE_FACT_CATALOG_PATH', filename);
  const db = new DatabaseSync(filename);
  try {
    db.exec(`INSERT INTO facts VALUES('background','赛事','新增双语候选','背景','Earlier background','2015-01-01','report','标题','报道日');
      INSERT INTO fact_sources VALUES('background',7,'背景报道');
      CREATE TABLE source_reviews(news_id INTEGER PRIMARY KEY,prior_importance,reviewed_importance,reason,evidence_level,fact_verdict);
      INSERT INTO source_reviews VALUES(28,'general','reference','日常采访','标题','仅供参考')`);
  } finally { db.close(); }
  expect(await factCatalogPage({ q:'#7' })).toMatchObject({
    items:[{ facts:[{ fact_id:'f7',role:'主来源' },{ fact_id:'background',role:'背景报道' }] }],
  });
  expect(await factCatalogPage({ q:'#28' })).toMatchObject({
    items:[{ facts:[], prior_importance:'general',reviewed_importance:'reference',review_reason:'日常采访',fact_verdict:'仅供参考' }],
  });
});
