import { createHash } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

export function factCatalogPath(): string {
  const root = path.resolve(__dirname, '../../..');
  if (process.env.TIMELINE_FACT_CATALOG_PATH) return path.resolve(root, process.env.TIMELINE_FACT_CATALOG_PATH);
  const directory = path.join(root, 'output/hltv-news/pre-singapore-2026');
  const active = path.join(directory, 'active/facts.sqlite3');
  return statSync(active, { throwIfNoEntry: false })?.isFile() ? active : path.join(directory, 'facts.sqlite3');
}

export function openFactCatalog(filename = factCatalogPath()): DatabaseSync | null {
  if (!statSync(filename, { throwIfNoEntry: false })) return null;
  return new DatabaseSync(filename, { readOnly: true });
}

export const factDecisions = ['pending', 'approved', 'returned'] as const;
type Decision = typeof factDecisions[number];
type ReviewRequest = { factId: string; fingerprint: string; revision: number; decision: Decision };
type StoredReview = { fact_id: string; fingerprint: string; revision: number; decision: Decision };
export type FactFilter = { topic?: string; disposition?: string; rating?: string; manual?: Decision | ''; q?: string; page?: number };
type Fact = {
  news_id: number; fact_id: string; topic: string; disposition: string; fact_zh: string | null; fact_en: string;
  sort_date: string; date_basis: string; evidence: string; editorial_note: string; role: string;
  prior_importance: string | null; reviewed_importance: string | null; review_reason: string | null;
  evidence_level: string | null; fact_verdict: string | null;
  manual: { fingerprint: string; revision: number; decision: Decision };
};
type Source = {
  news_id: number; published_date: string; url: string; original_title: string; source_zh: string | null;
  topic: string; disposition: string; reason: string; origin_set: string; known_event_date: string | null;
  body_review: string | null; body_evidence: string | null;
  prior_importance?: string | null; reviewed_importance?: string | null; review_reason?: string | null;
  evidence_level?: string | null; fact_verdict?: string | null;
};

const sourceReviewFields = ',sr.prior_importance,sr.reviewed_importance,sr.reason AS review_reason,sr.evidence_level,sr.fact_verdict';

function factReviewPath(): string {
  return path.resolve(__dirname, '../..', process.env.TIMELINE_FACT_REVIEW_PATH || 'data/timeline-fact-reviews.sqlite3');
}

function reviewFingerprints(db: DatabaseSync, hasReviews: boolean, sourceReviews: boolean) {
  const factQuery = db.prepare('SELECT * FROM facts WHERE fact_id=?');
  const sourceQuery = db.prepare(`SELECT x.role,s.news_id,s.published_date,s.url,s.original_title,s.source_zh,
    s.topic,s.disposition,s.reason,s.known_event_date,s.body_review,s.body_evidence${sourceReviews ? sourceReviewFields : ''}
    FROM fact_sources x JOIN sources s USING(news_id) ${sourceReviews ? 'LEFT JOIN source_reviews sr USING(news_id)' : ''}
    WHERE x.fact_id=? ORDER BY s.news_id`);
  const ratingQuery = hasReviews ? db.prepare(`SELECT prior_importance,reviewed_importance,reason,evidence_level,
    fact_verdict FROM reviews WHERE fact_id=?`) : null;
  const cache = new Map<string, string>();
  return (id: string) => {
    if (cache.has(id)) return cache.get(id)!;
    const fact = factQuery.get(id);
    if (!fact) return null;
    const evidence = [fact, sourceQuery.all(id), ratingQuery?.get(id) ?? null];
    const token = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
    cache.set(id, token);
    return token;
  };
}

function readPage(filename: string, reviewFile: string, filter: FactFilter) {
  const db = openFactCatalog(filename);
  if (!db) return { available: false as const };
  let reviewsDb: DatabaseSync | null = null;
  try {
    db.exec('BEGIN');
    const hasReviews = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reviews'").get());
    const sourceReviews = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_reviews'").get());
    const fingerprint = reviewFingerprints(db, hasReviews, sourceReviews);
    reviewsDb = openFactCatalog(reviewFile);
    reviewsDb?.exec('PRAGMA busy_timeout=2000; BEGIN');
    const stored = reviewsDb?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='decisions'").get()
      ? reviewsDb : null;
    const findReview = stored?.prepare('SELECT * FROM decisions WHERE fact_id=?');
    const where: string[] = [];
    const params: (string | number)[] = [];
    const fields = (['topic', 'disposition'] as const).filter(key => filter[key]);
    if (filter.rating || filter.manual) {
      const match = fields.map(key => 'f.' + key + ' = ?');
      params.push(...fields.map(key => filter[key]!));
      let joins = '';
      if (filter.rating) {
        if (hasReviews) {
          joins += ' JOIN reviews r USING(fact_id)';
          match.push('r.reviewed_importance = ?');
          params.push(filter.rating);
        } else match.push('0');
      }
      if (filter.manual) {
        // Only previously decided facts need hashing to detect a changed snapshot.
        db.exec('CREATE TEMP TABLE current_reviews(fact_id TEXT PRIMARY KEY, decision TEXT NOT NULL)');
        const insert = db.prepare('INSERT INTO current_reviews VALUES (?,?)');
        const decisions = stored?.prepare("SELECT * FROM decisions WHERE decision!='pending'").iterate();
        for (const row of decisions ?? []) {
          if (fingerprint(String(row.fact_id)) === row.fingerprint) insert.run(row.fact_id, row.decision);
        }
        joins += ' LEFT JOIN current_reviews m USING(fact_id)';
        match.push("coalesce(m.decision,'pending')=?");
        params.push(filter.manual);
      }
      where.push(`s.news_id IN (SELECT x.news_id FROM fact_sources x JOIN facts f USING(fact_id)${joins}
        WHERE ${match.join(' AND ')})`);
    } else if (fields.length) {
      const sourceConditions = fields.map(key => 's.' + key + ' = ?').join(' AND ');
      const factConditions = fields.map(key => 'f.' + key + ' = ?').join(' AND ');
      const values = fields.map(key => filter[key]!);
      where.push(`((${sourceConditions}) OR s.news_id IN (
        SELECT x.news_id FROM fact_sources x JOIN facts f USING(fact_id) WHERE ${factConditions}
      ))`);
      params.push(...values, ...values);
    }
    const q = filter.q?.trim();
    if (q) {
      if (/^#?\d+$/.test(q)) {
        where.push('s.news_id = ?');
        params.push(q.replace(/^#/, ''));
      } else {
        where.push(`(instr(lower(s.original_title), lower(?)) OR instr(lower(s.source_zh), lower(?))
          OR s.news_id IN (SELECT x.news_id FROM facts f JOIN fact_sources x USING(fact_id)
            WHERE instr(lower(f.fact_zh), lower(?)) OR instr(lower(f.fact_en), lower(?))))`);
        params.push(q, q, q, q);
      }
    }
    const size = 25;
    const sources = db.prepare(`SELECT s.news_id,s.published_date,s.url,s.original_title,s.source_zh,s.topic,
      s.disposition,s.reason,s.origin_set,s.known_event_date,s.body_review,s.body_evidence${sourceReviews ? sourceReviewFields : ''}
      FROM sources s ${sourceReviews ? 'LEFT JOIN source_reviews sr USING(news_id)' : ''} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY s.published_date DESC,s.news_id DESC LIMIT ? OFFSET ?`)
      .all(...params, size + 1, ((filter.page ?? 1) - 1) * size) as Source[];
    const hasMore = sources.length > size;
    if (hasMore) sources.pop();
    const bySource = new Map<number, Fact[]>();
    if (sources.length) {
      const placeholders = sources.map(() => '?').join(',');
      const reviews = hasReviews ? ',r.prior_importance,r.reviewed_importance,r.reason AS review_reason,r.evidence_level,r.fact_verdict' : '';
      const facts = db.prepare(`SELECT x.news_id,x.role,f.*${reviews} FROM fact_sources x JOIN facts f USING(fact_id)
        ${hasReviews ? 'LEFT JOIN reviews r USING(fact_id)' : ''}
        WHERE x.news_id IN (${placeholders}) ORDER BY x.news_id,
          CASE x.role WHEN '主来源' THEN 0 WHEN '关联报道' THEN 1 ELSE 2 END,f.sort_date,f.fact_id`)
        .all(...sources.map(source => source.news_id)) as Omit<Fact, 'manual'>[];
      for (const fact of facts) {
        const token = fingerprint(fact.fact_id)!;
        const record = findReview?.get(fact.fact_id) as StoredReview | undefined;
        const decision = record?.fingerprint === token ? record.decision : 'pending';
        if ((filter.manual && decision !== filter.manual) ||
            (filter.rating && fact.reviewed_importance !== filter.rating) ||
            ((filter.manual || filter.rating) && fields.some(key => fact[key] !== filter[key]))) continue;
        const list = bySource.get(fact.news_id) ?? [];
        list.push({ ...fact, manual: { fingerprint: token, revision: record?.revision ?? 0, decision } });
        bySource.set(fact.news_id, list);
      }
    }
    const summary = db.prepare(`SELECT (SELECT count(*) FROM sources) AS sources,
      (SELECT count(*) FROM facts) AS facts, (SELECT max(published_date) FROM sources) AS lastDate`).get() as
      { sources: number; facts: number; lastDate: string | null };
    const options = (field: 'topic' | 'disposition') => db.prepare(
      `SELECT ${field} AS value FROM sources UNION SELECT ${field} FROM facts ORDER BY value`
    ).all().map(row => String(row.value));
    return {
      available: true as const, summary, topics: options('topic'), dispositions: options('disposition'),
      ratings: hasReviews ? db.prepare('SELECT DISTINCT reviewed_importance FROM reviews ORDER BY reviewed_importance').all()
        .map(row => String(row.reviewed_importance)) : [], hasMore,
      items: sources.map(source => ({ ...source, facts: bySource.get(source.news_id) ?? [] })),
    };
  } finally {
    reviewsDb?.close();
    db.close();
  }
}

type ReviewResult = { ok: true } | { ok: false; status: 404 | 409 };
function writeReview(filename: string, reviewFile: string, input: ReviewRequest, actor: string): ReviewResult {
  const db = openFactCatalog(filename);
  if (!db) return { ok: false, status: 404 };
  let manual: DatabaseSync | undefined;
  try {
    db.exec('BEGIN');
    const ratings = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reviews'").get());
    const sourceRatings = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_reviews'").get());
    const current = reviewFingerprints(db, ratings, sourceRatings)(input.factId);
    if (!current) return { ok: false, status: 404 };
    if (current !== input.fingerprint) return { ok: false, status: 409 };
    mkdirSync(path.dirname(reviewFile), { recursive: true });
    manual = new DatabaseSync(reviewFile);
    manual.exec(`PRAGMA busy_timeout=2000; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS decisions(fact_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
        revision INTEGER NOT NULL, decision TEXT NOT NULL, actor TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
    const previous = manual.prepare('SELECT revision FROM decisions WHERE fact_id=?').get(input.factId);
    if ((previous?.revision ?? 0) !== input.revision) return { ok: false, status: 409 };
    // Keep the revision even when resetting to pending, so a stale tab cannot override a later decision.
    manual.prepare(`INSERT INTO decisions VALUES (?,?,?,?,?,?) ON CONFLICT(fact_id) DO UPDATE SET
      fingerprint=excluded.fingerprint,revision=excluded.revision,decision=excluded.decision,
      actor=excluded.actor,updated_at=excluded.updated_at`)
      .run(input.factId, current, input.revision + 1, input.decision, actor, Date.now());
    manual.exec('COMMIT');
    return { ok: true };
  } finally {
    manual?.close();
    db.close();
  }
}

// Keep full-text scans of the independent editorial snapshot off the live game's event loop.
if (!isMainThread && workerData?.task === 'timeline-fact-page') {
  parentPort!.postMessage(readPage(workerData.filename, workerData.reviewFile, workerData.filter));
}
if (!isMainThread && workerData?.task === 'timeline-fact-review') {
  parentPort!.postMessage(writeReview(workerData.filename, workerData.reviewFile, workerData.input, workerData.actor));
}

const MAX_CATALOG_WORKERS = 2;
let activeWorkers = 0;
const workerQueue: Array<() => void> = [];
function acquireWorker(): Promise<void> {
  if (activeWorkers < MAX_CATALOG_WORKERS) {
    activeWorkers++;
    return Promise.resolve();
  }
  return new Promise((resolve) => workerQueue.push(() => { activeWorkers++; resolve(); }));
}
function releaseWorker() {
  activeWorkers--;
  const next = workerQueue.shift();
  if (next) next();
}

async function runCatalogWorker<T>(request: { task: string; filter?: FactFilter; input?: ReviewRequest; actor?: string }): Promise<T> {
  await acquireWorker();
  try {
    return await new Promise<T>((resolve, reject) => {
      const worker = new Worker(__filename, {
        workerData: { ...request, filename: factCatalogPath(), reviewFile: factReviewPath() },
        execArgv: __filename.endsWith('.ts') ? ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'] : [],
      });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => { if (code !== 0) reject(new Error('Fact catalog worker exited: ' + code)); });
    });
  } finally {
    releaseWorker();
  }
}

export function factCatalogPage(filter: FactFilter) {
  return runCatalogWorker<ReturnType<typeof readPage>>({ task: 'timeline-fact-page', filter });
}

export function setFactReview(input: ReviewRequest, actor: string) {
  return runCatalogWorker<ReviewResult>({ task: 'timeline-fact-review', input, actor });
}
