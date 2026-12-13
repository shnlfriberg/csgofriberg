import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { z } from 'zod';
import { isPg, withUpdateLock } from '../../../../server/src/db/dialect';
import { db } from '../../../../server/src/db/knex';
import { fingerprint, lockRow, transaction } from '../../../../server/src/db/transaction';
import { HttpError } from '../../../../server/src/middleware/common';
import { playableNewsCards } from '../catalog';
import { NEWS_FIELDS } from './schema';
import { countedTiers, importanceCounts, newsImportance, type StoredCounts } from './importance';
export { newsImportance } from './importance';

export const NEWS_CHUNK_BYTES = 384 * 1024;
export const NEWS_CHUNK_ROWS = 750;
export const NEWS_MAX_ROWS = 150_000;
const SQL_BATCH_ROWS = Math.floor(999 / (NEWS_FIELDS.length + 2)); // Include version and digest.
const IMPORT_TTL = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 50;
type Status = 'uploading' | 'prepared' | 'published' | 'noop';

const safeText = (max: number) => z.string().max(max).refine((text) => !text.includes('\0'));
const requiredText = (max: number) => safeText(max).refine((text) => text.trim().length > 0);
export const newsImportMode = z.enum(['merge', 'replace']);
export const newsBodyReview = z.enum(['pending', 'verified', 'not_requested']);
export const newsRow = z.strictObject({
  news_id: z.number().int().min(1).max(2_147_483_647),
  url: requiredText(2048),
  original_title: requiredText(800),
  published_date: z.iso.date(),
  title_zh: safeText(800),
  event_key: requiredText(200),
  event_zh: safeText(800),
  event_date: z.iso.date().nullable(),
  kind: requiredText(80),
  importance: newsImportance,
  importance_reason: safeText(800),
  review_status: z.enum(['reviewed', 'draft']),
  origin: requiredText(200),
  body_evidence: requiredText(8000).optional(),
  body_verified_at: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional(),
  body_review: newsBodyReview.optional(),
  body_review_reason: requiredText(800).optional(),
  related_news_ids: z.array(z.number().int().positive().max(2_147_483_647)).min(1).max(100).optional(),
  occurrence_number: z.number().int().min(1).max(1_000_000).optional(),
  occurrence_scope: requiredText(240).optional(),
}).superRefine((row, ctx) => {
  if (Boolean(row.occurrence_number) !== Boolean(row.occurrence_scope)) {
    ctx.addIssue({ code: 'custom', path: ['occurrence_scope'], message: '请同时填写发生次数与统计范围' });
  }
  if (row.related_news_ids && (row.related_news_ids.includes(row.news_id) || new Set(row.related_news_ids).size !== row.related_news_ids.length)) {
    ctx.addIssue({ code: 'custom', path: ['related_news_ids'], message: '关联报道须使用其他唯一新闻编号' });
  }
  if (row.body_review === 'verified' && !row.body_evidence) {
    ctx.addIssue({ code: 'custom', path: ['body_evidence'], message: '已核正文须填写依据' });
  }
  if (row.body_review === 'pending' && !row.body_review_reason) {
    ctx.addIssue({ code: 'custom', path: ['body_review_reason'], message: '请填写需要核实的问题' });
  }
  if (Boolean(row.body_evidence) !== Boolean(row.body_verified_at)) {
    ctx.addIssue({ code: 'custom', path: ['body_evidence'], message: '请同时填写正文核对依据和核对日期' });
  }
  let matches = false;
  try {
    const url = new URL(row.url);
    const id = /^\/news\/([1-9]\d*)(?:\/|$)/.exec(url.pathname)?.[1];
    matches = ['http:', 'https:'].includes(url.protocol) &&
      ['hltv.org', 'www.hltv.org'].includes(url.host) &&
      !url.username && !url.password && id === String(row.news_id);
  } catch {
    // A malformed URL fails the same source check.
  }
  if (!matches) ctx.addIssue({ code: 'custom', path: ['url'], message: 'URL 必须对应同一 HLTV 新闻编号' });
  if (row.review_status === 'reviewed') {
    for (const key of ['title_zh', 'event_zh', 'importance_reason'] as const) {
      if (!row[key].trim()) ctx.addIssue({ code: 'custom', path: [key], message: '已审记录须填写此字段' });
    }
  }
});

export type NewsRow = z.infer<typeof newsRow>;
type StoredNewsRow = Omit<NewsRow, 'related_news_ids'> & { related_news_ids?: string | null; version: string; digest: string };

// Old snapshots omit both fields. Keep them importable without changing their content digest.
function portableRow(row: Omit<StoredNewsRow, 'version' | 'digest'>): NewsRow {
  const { related_news_ids, ...entry } = row;
  for (const field of ['body_evidence', 'body_verified_at', 'body_review', 'body_review_reason', 'occurrence_number', 'occurrence_scope'] as const) {
    if (entry[field] == null) delete entry[field];
  }
  return related_news_ids ? { ...entry, related_news_ids: JSON.parse(related_news_ids) } : entry;
}
type ImportRow = StoredCounts & {
  version: string;
  actor: string;
  status: Status;
  base_revision: number;
  created_at: string | number;
  expires_at: string | number;
  published_at: string | number | null;
  next_chunk: number;
  received: number;
  added: number;
  changed: number;
  removed: number;
  import_mode: z.infer<typeof newsImportMode>;
  result_version: string | null;
  result_revision: number | null;
};
type Pointer = { id: number; version: string; revision: number };
type Filter = {
  page?: number;
  version?: string;
  q?: string;
  importance?: NewsRow['importance'];
  scope?: 'events' | 'playable';
  bodyReview?: NewsRow['body_review'];
  from?: string;
  to?: string;
  dateField?: 'published' | 'event';
};

function checkRevision(current: Pointer, revision: number) {
  if (current.revision !== revision) throw new HttpError(409, 'STALE_ROUND');
}

async function activePointer(conn: Knex = db): Promise<Pointer> {
  const pointer = await conn<Pointer>('timeline_news_pointer').where({ id: 1 }).first();
  if (!pointer) throw new Error('The news library has not been initialized');
  return pointer;
}

async function activePointerForUpdate(trx: Knex.Transaction): Promise<Pointer> {
  const pointer: Pointer | undefined = await lockRow(trx, 'timeline_news_pointer', { id: 1 });
  if (!pointer) throw new Error('The news library has not been initialized');
  return pointer;
}

async function ownedImport(trx: Knex.Transaction, version: string, actor: string): Promise<ImportRow> {
  const row: ImportRow | undefined = await lockRow(trx, 'timeline_news_versions', { version, actor });
  if (!row) throw new HttpError(404, 'NOT_FOUND');
  if (row.status !== 'published' && Number(row.expires_at) < Date.now()) {
    throw new HttpError(410, 'NEWS_IMPORT_EXPIRED');
  }
  return row;
}

async function clearImport(trx: Knex.Transaction, version: string, removeVersion: boolean) {
  await trx('timeline_news_chunks').where({ version }).del();
  await trx('timeline_news_rows').where({ version }).del();
  if (removeVersion) await trx('timeline_news_versions').where({ version }).del();
}

export async function beginNewsImport(actor: string, revision: number, mode: z.infer<typeof newsImportMode> = 'merge') {
  const version = randomUUID();
  return transaction(async (trx) => {
    checkRevision(await activePointer(trx), revision);
    const now = Date.now();
    const expired = withUpdateLock(
      trx,
      trx<ImportRow>('timeline_news_versions')
        .whereIn('status', ['uploading', 'prepared', 'noop'])
        .andWhere('expires_at', '<', now)
        .select('version')
        .orderBy('expires_at')
        .limit(20),
      { skipLocked: true },
    );
    for (const row of await expired) await clearImport(trx, row.version, true);
    await trx('timeline_news_versions').insert({
      version, actor, status: 'uploading', base_revision: revision, import_mode: mode,
      created_at: now, expires_at: now + IMPORT_TTL,
    });
    return { version };
  });
}

export async function appendNewsChunk(actor: string, version: string, chunk: number, input: unknown[]) {
  if (!Number.isInteger(chunk) || chunk < 0 || chunk >= NEWS_MAX_ROWS || !input.length || input.length > NEWS_CHUNK_ROWS ||
      Buffer.byteLength(JSON.stringify({ rows: input })) > NEWS_CHUNK_BYTES) {
    throw new HttpError(400, 'VALIDATION_FAILED');
  }
  const ids = new Set<number>();
  const rows = input.map((value, index) => {
    const result = newsRow.safeParse(value);
    if (!result.success) {
      const issue = result.error.issues[0];
      throw new HttpError(400, 'VALIDATION_FAILED', {
        row: index + 1, field: issue.path.join('.'), reason: issue.message,
      });
    }
    const row = result.data;
    if (ids.has(row.news_id)) throw new HttpError(400, 'NEWS_DUPLICATE_ID', { news_id: row.news_id });
    ids.add(row.news_id);
    return { version, ...row, body_evidence: row.body_evidence ?? null,
      body_verified_at: row.body_verified_at ?? null, body_review: row.body_review ?? null,
      body_review_reason: row.body_review_reason ?? null,
      related_news_ids: row.related_news_ids ? JSON.stringify(row.related_news_ids) : null,
      occurrence_number: row.occurrence_number ?? null, occurrence_scope: row.occurrence_scope ?? null, digest: fingerprint(row) };
  });
  const digest = fingerprint(rows.map((row) => row.digest));
  return transaction(async (trx) => {
    const importRow = await ownedImport(trx, version, actor);
    if (chunk < importRow.next_chunk) {
      const previous = await trx('timeline_news_chunks').where({ version, chunk }).first('digest');
      if (previous?.digest !== digest) throw new HttpError(409, 'NEWS_CHUNK_CONFLICT');
      return { nextChunk: importRow.next_chunk, received: importRow.received };
    }
    if (importRow.status !== 'uploading') throw new HttpError(409, 'NEWS_IMPORT_STATE');
    if (chunk !== importRow.next_chunk) {
      throw new HttpError(409, 'NEWS_CHUNK_OUT_OF_ORDER', { nextChunk: importRow.next_chunk });
    }
    const received = importRow.received + rows.length;
    if (received > NEWS_MAX_ROWS) throw new HttpError(413, 'NEWS_LIMIT_REACHED');
    for (let start = 0; start < rows.length; start += SQL_BATCH_ROWS) {
      const batch = rows.slice(start, start + SQL_BATCH_ROWS);
      const duplicate = await trx('timeline_news_rows').where({ version })
        .whereIn('news_id', batch.map((row) => row.news_id)).first('news_id');
      if (duplicate) throw new HttpError(400, 'NEWS_DUPLICATE_ID', { news_id: duplicate.news_id });
      await trx('timeline_news_rows').insert(batch);
    }
    const nextChunk = chunk + 1;
    await trx('timeline_news_chunks').insert({ version, chunk, digest });
    await trx('timeline_news_versions').where({ version }).update({
      next_chunk: nextChunk, received, expires_at: Date.now() + IMPORT_TTL,
    });
    return { nextChunk, received };
  });
}

function summary(row: ImportRow) {
  return { version: row.version, added: row.added, changed: row.changed, removed: row.removed,
    total: row.total, important: row.important, tiers: importanceCounts(row) };
}

export async function previewNewsImport(actor: string, version: string, chunks: number) {
  return transaction(async (trx) => {
    const upload = await ownedImport(trx, version, actor);
    const current = await activePointer(trx);
    checkRevision(current, upload.base_revision);
    if (chunks !== upload.next_chunk || !upload.received ||
        !['uploading', 'prepared'].includes(upload.status)) {
      throw new HttpError(409, 'NEWS_IMPORT_STATE');
    }
    if (upload.status === 'prepared') return summary(upload);
    const base = await trx<ImportRow>('timeline_news_versions').where({ version: current.version }).first();
    if (!base) throw new Error('The active news version is missing');
    const difference = await trx('timeline_news_rows as n')
      .where('n.version', version)
      .leftJoin('timeline_news_rows as p', function () {
        this.on('p.news_id', '=', 'n.news_id').andOnVal('p.version', '=', current.version);
      })
      .first(
        trx.raw('sum(case when p.news_id is null then 1 else 0 end) as new_count'),
        trx.raw('sum(case when p.news_id is not null and p.digest <> n.digest then 1 else 0 end) as changed_count'),
        ...countedTiers.flatMap((tier) => [
          trx.raw('sum(case when n.importance = ? then 1 else 0 end) as ??', [tier, 'new_' + tier]),
          trx.raw('sum(case when p.importance = ? then 1 else 0 end) as ??', [tier, 'old_' + tier]),
        ]),
      );
    const added = Number(difference.new_count);
    const replacing = upload.import_mode === 'replace';
    const counts = {
      added, changed: Number(difference.changed_count),
      removed: replacing ? base.total - (upload.received - added) : 0,
      total: replacing ? upload.received : base.total + added,
      historical: 0, important: 0, routine: 0, reference: 0,
    };
    for (const tier of countedTiers) {
      counts[tier] = Number(difference['new_' + tier]) + (replacing ? 0 : base[tier] - Number(difference['old_' + tier]));
    }
    if (counts.total > NEWS_MAX_ROWS) throw new HttpError(413, 'NEWS_LIMIT_REACHED');
    await trx('timeline_news_versions').where({ version }).update({
      ...counts, status: 'prepared', expires_at: Date.now() + IMPORT_TTL,
    });
    return summary({ ...upload, ...counts });
  });
}

async function updatePointer(trx: Knex.Transaction, pointer: Pointer, version: string) {
  const revision = pointer.revision + 1;
  const changed = await trx('timeline_news_pointer').where({ id: 1, revision: pointer.revision })
    .update({ version, revision });
  if (!changed) throw new HttpError(409, 'STALE_ROUND');
  return revision;
}

export async function publishNewsImport(actor: string, version: string) {
  return transaction(trx => publishNewsImportIn(trx, actor, version));
}

export async function publishNewsImportIn(trx: Knex.Transaction, actor: string, version: string) {
  const upload = await ownedImport(trx, version, actor);
  if (upload.result_version && upload.result_revision !== null) {
    return { version: upload.result_version, revision: upload.result_revision, unchanged: upload.status === 'noop' };
  }
  if (upload.status !== 'prepared') throw new HttpError(409, 'NEWS_IMPORT_STATE');
  const pointer = await activePointerForUpdate(trx);
  checkRevision(pointer, upload.base_revision);
  if (!upload.added && !upload.changed && !upload.removed) {
    await clearImport(trx, version, false);
    await trx('timeline_news_versions').where({ version }).update({
      status: 'noop', result_version: pointer.version, result_revision: pointer.revision,
    });
    return { version: pointer.version, revision: pointer.revision, unchanged: true };
  }
  // Copy only IDs absent from the staged import. Static column names are shared with validation/export.
  const fields = [...NEWS_FIELDS, 'digest'].join(', ');
  if (upload.import_mode === 'merge') await trx.raw(
    'insert into timeline_news_rows (version, ' + fields + ') ' +
    'select ?, ' + fields + ' from timeline_news_rows as previous ' +
    'where previous.version = ? and not exists (select 1 from timeline_news_rows as incoming ' +
    'where incoming.version = ? and incoming.news_id = previous.news_id)',
    [version, pointer.version, version],
  );
  const revision = await updatePointer(trx, pointer, version);
  await trx('timeline_news_versions').where({ version }).update({
    status: 'published', published_at: Date.now(), result_version: version, result_revision: revision,
  });
  await trx('timeline_news_chunks').where({ version }).del();
  return { version, revision, unchanged: false };
}

export async function cancelNewsImport(actor: string, version: string) {
  await transaction(async (trx) => {
    const row: ImportRow | undefined = await lockRow(trx, 'timeline_news_versions', { version, actor });
    if (!row || row.status === 'published') return;
    await clearImport(trx, version, true);
  });
}

export async function newsLibraryInfo() {
  const state = await db('timeline_news_pointer as p')
    .join('timeline_news_versions as v', 'v.version', 'p.version').where('p.id', 1)
    .first('p.version', 'p.revision', 'v.total', ...countedTiers.map((tier) => 'v.' + tier));
  if (!state) throw new Error('The news library has not been initialized');
  return { version: state.version as string, revision: Number(state.revision), total: Number(state.total),
    important: Number(state.important), tiers: importanceCounts(state as StoredCounts) };
}

export async function activateNewsVersion(version: string, revision: number) {
  return transaction(async (trx) => {
    await getNewsVersion(version, trx);
    const pointer = await activePointerForUpdate(trx);
    checkRevision(pointer, revision);
    return { version, revision: version === pointer.version ? revision : await updatePointer(trx, pointer, version) };
  });
}

export async function getNewsVersion(version: string, conn: Knex = db) {
  const row = await conn<ImportRow>('timeline_news_versions').where({ version, status: 'published' }).first();
  if (!row) throw new HttpError(404, 'NOT_FOUND');
  return row;
}

export async function newsVersions(page: number) {
  const limit = 25;
  const versions = await db<ImportRow>('timeline_news_versions').where({ status: 'published' })
    .orderBy([{ column: 'published_at', order: 'desc' }, { column: 'version', order: 'asc' }])
    .offset((page - 1) * limit).limit(limit + 1);
  return {
    versions: versions.slice(0, limit).map((row) => ({
      ...summary(row), actor: row.actor, publishedAt: Number(row.published_at),
    })),
    hasMore: versions.length > limit,
  };
}

export async function listNewsRows(filter: Filter) {
  const version = filter.version ?? (await activePointer()).version;
  if (filter.version) await getNewsVersion(version);
  if (filter.from && filter.to && filter.from > filter.to) throw new HttpError(400, 'VALIDATION_FAILED');
  const dateField = filter.dateField === 'event' ? 'event_date' : 'published_date';
  const query = db<StoredNewsRow>('timeline_news_rows').where({ version }).select(...NEWS_FIELDS);
  if (filter.importance) query.andWhere('importance', filter.importance);
  if (filter.bodyReview) query.andWhere('body_review', filter.bodyReview);
  const cards = filter.scope === 'playable' ? await playableNewsCards(db) : null;
  if (cards) {
    // A bound JSON array avoids the SQLite variable limit on large editions.
    const ids = (values: number[]) => db.raw(isPg(db)
      ? 'select cast(value as integer) from jsonb_array_elements_text(?::jsonb)'
      : 'select cast(value as integer) from json_each(?)', [JSON.stringify(values)]);
    query.whereRaw('news_id in (?)', [ids([...cards.keys()])]);
    const transfers = [...cards].filter(([, items]) => items.some(item => item.category === 'transfer')).map(([id]) => id);
    query.orderByRaw('case when news_id in (?) or event_date <> published_date then 0 else 1 end', [ids(transfers)]);
  }
  if (filter.scope === 'events') query.whereNot('importance', 'reference');
  if (filter.from) query.andWhere(dateField, '>=', filter.from);
  if (filter.to) query.andWhere(dateField, '<=', filter.to);
  if (filter.q) {
    const pattern = '%' + filter.q.toLowerCase().replace(/[!%_]/g, '!$&') + '%';
    query.andWhere((group) => {
      for (const key of ['original_title', 'title_zh', 'event_zh', 'event_key']) {
        group.orWhereRaw("lower(??) like ? escape '!'", [key, pattern]);
      }
      if (/^\d{1,10}$/.test(filter.q!) && Number(filter.q) <= 2_147_483_647) {
        group.orWhere('news_id', Number(filter.q));
      }
    });
  }
  const rows = await query
    .orderBy([{ column: 'published_date', order: 'desc' }, { column: 'news_id', order: 'desc' }])
    .offset(((filter.page ?? 1) - 1) * PAGE_SIZE).limit(PAGE_SIZE + 1);
  return { version, items: rows.slice(0, PAGE_SIZE).map(row => ({ ...portableRow(row), ...(cards ? { cards: cards.get(row.news_id) } : {}) })), hasMore: rows.length > PAGE_SIZE };
}

export async function* exportNewsRows(version: string): AsyncGenerator<string> {
  let cursor = 0;
  for (;;) {
    const batch = await db<StoredNewsRow>('timeline_news_rows').where({ version }).andWhere('news_id', '>', cursor)
      .select(...NEWS_FIELDS).orderBy('news_id').limit(400);
    if (!batch.length) return;
    yield batch.map((row) => JSON.stringify(portableRow(row))).join('\n') + '\n';
    cursor = batch[batch.length - 1].news_id;
  }
}
