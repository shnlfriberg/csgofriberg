import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash, type Hash } from 'node:crypto';
import { z } from 'zod';

const actor = 'local-cli';

async function* readLines(path: string, maxLength: number, digest?: Hash) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  for await (const chunk of createReadStream(path)) {
    digest?.update(chunk);
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');
    pending = lines.pop() ?? '';
    if (pending.length > maxLength) throw new Error('A JSONL input line exceeds the maximum size.');
    yield* lines;
  }
  pending += decoder.decode();
  if (pending) yield pending;
}

async function previewFile(path: string, library: typeof import('./library'), mode: 'merge' | 'replace',
  expected?: { revision: number; fileHash: string }) {
  const { appendNewsChunk, beginNewsImport, cancelNewsImport, newsLibraryInfo,
    previewNewsImport, NEWS_CHUNK_BYTES, NEWS_CHUNK_ROWS } = library;
  const revision = expected?.revision ?? (await newsLibraryInfo()).revision;
  const digest = createHash('sha256');
  const { version } = await beginNewsImport(actor, revision, mode);
  let chunk = 0;
  let lineNumber = 0;
  let rows: unknown[] = [];
  let lineNumbers: number[] = [];
  let bytes = 12;

  async function flush() {
    if (!rows.length) return;
    try {
      await appendNewsChunk(actor, version, chunk, rows);
    } catch (e) {
      const error = e as { code?: string; details?: { row?: number; reason?: string; news_id?: number } };
      const details = error.details;
      const line = lineNumbers[(details?.row ?? 1) - 1];
      throw new Error('Input row ' + line + ': ' + [error.code, details?.reason, details?.news_id].filter(Boolean).join(' '), { cause: e });
    }
    chunk++;
    rows = [];
    lineNumbers = [];
    bytes = 12;
  }

  try {
    for await (const line of readLines(path, NEWS_CHUNK_BYTES, digest)) {
      lineNumber++;
      if (!line.trim()) continue;
      if (Buffer.byteLength(line) > NEWS_CHUNK_BYTES - 12) throw new Error('Input row ' + lineNumber + ' is too large');
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch (e) {
        throw new Error('Invalid JSON on input row ' + lineNumber, { cause: e });
      }
      const size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (size + 12 > NEWS_CHUNK_BYTES) throw new Error('Input row ' + lineNumber + ' is too large');
      if (rows.length >= NEWS_CHUNK_ROWS || bytes + size > NEWS_CHUNK_BYTES) await flush();
      rows.push(row);
      lineNumbers.push(lineNumber);
      bytes += size;
    }
    await flush();
    if (expected && digest.digest('hex') !== expected.fileHash) throw new Error('News input changed while staging.');
    return await previewNewsImport(actor, version, chunk);
  } catch (e) {
    await cancelNewsImport(actor, version).catch(() => undefined);
    throw e;
  }
}

const baseState = z.object({ newsVersion: z.uuid(), newsRevision: z.coerce.number().int().nonnegative(),
  cardRevision: z.coerce.number().int().positive() });
type Base = z.infer<typeof baseState>;

/** Inspect raw input and live version metadata without creating a staging version. */
export async function inspectEdition(newsFile: string, cardFile: string, expected: Base) {
  const [{ db }, { inspectPlayerManifest }, { checkReferences }, library, { fingerprint }] = await Promise.all([
    import('../db/knex'), import('../timeline-sort/catalog'), import('../timeline-sort/media'),
    import('./library'), import('../card-link/transaction'),
  ]);
  const [news, catalog] = await Promise.all([
    library.newsLibraryInfo(), db('timeline_catalog').where({ id:1 }).first('revision','version'),
  ]);
  if (news.version !== expected.newsVersion || news.revision !== expected.newsRevision ||
      Number(catalog?.revision) !== expected.cardRevision) throw new Error('The active news or card revision changed.');
  const rawCards = await readFile(cardFile);
  const cardFileHash = createHash('sha256').update(rawCards).digest('hex');
  const entry = await inspectPlayerManifest(db, JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(rawCards)));
  const cards: import('../timeline-sort/rules').SourceCard[] = JSON.parse(entry.payload).cards;
  await checkReferences(cards);
  const baseRows = new Map<number, string>((await db('timeline_news_rows').where({ version:news.version })
    .select('news_id','digest')).map(row => [Number(row.news_id),row.digest]));
  const sourceIds = new Set<number>();
  const relatedSources = new Map<number, number>();
  const digest = createHash('sha256');
  let added = 0, changed = 0, lineNumber = 0;
  for await (const line of readLines(newsFile, library.NEWS_CHUNK_BYTES, digest)) {
    ++lineNumber;
    if (!line.trim()) continue;
    if (Buffer.byteLength(line) > library.NEWS_CHUNK_BYTES - 12) throw new Error('Oversize news row at line ' + lineNumber);
    let item;
    try { item = library.newsRow.parse(JSON.parse(line)); }
    catch (error) { throw new Error('Invalid news row at line ' + lineNumber + ': ' + String(error)); }
    if (sourceIds.has(item.news_id)) throw new Error('Duplicate news ID on line ' + lineNumber + ': ' + item.news_id);
    if (sourceIds.size >= library.NEWS_MAX_ROWS) throw new Error('News row limit reached.');
    sourceIds.add(item.news_id);
    for (const related of item.related_news_ids ?? []) relatedSources.set(related, item.news_id);
    const prior = baseRows.get(item.news_id);
    if (!prior) added++;
    else if (prior !== fingerprint(item)) changed++;
    baseRows.delete(item.news_id);
  }
  for (const [related, source] of relatedSources) {
    if (!sourceIds.has(related)) throw new Error('News ' + source + ' links to a missing related report: ' + related);
  }
  const uses = new Map<number, number>();
  for (const card of cards) {
    const match = card.news_url?.match(/^https?:\/\/(?:www\.)?hltv\.org\/news\/([1-9]\d*)(?:\/|$)/i);
    const id = Number(match?.[1]);
    if (!Number.isSafeInteger(id) || !sourceIds.has(id) ||
        (card.news_source_id != null && Number(card.news_source_id) !== id)) {
      throw new Error('Card ' + card.id + ' references a missing or mismatched HLTV news source: ' + card.news_url);
    }
    uses.set(id, (uses.get(id) ?? 0) + 1);
  }
  const newsFileHash = digest.digest('hex');
  const receipt = fingerprint([expected.newsVersion, expected.newsRevision, expected.cardRevision,
    catalog.version, newsFileHash, cardFileHash, entry.version]);
  const report = { receipt, base:expected, newsFileHash, cardFileHash, news: { total:sourceIds.size,
      added, changed, removed:baseRows.size, unchanged:sourceIds.size - added - changed },
    cards: { version:entry.version, total:cards.length, uniqueSources:uses.size,
      sourcesWithMultipleCards:[...uses.values()].filter(n => n > 1).length,
      newsWithoutCards:sourceIds.size - uses.size, availability:entry.summary.availabilityByHand } };
  return { entry, report };
}

export async function runEdition(newsFile: string, cardFile: string, expected: Base, receipt?: string) {
  const { entry, report } = await inspectEdition(newsFile, cardFile, expected);
  if (receipt === undefined) return report;
  if (receipt !== report.receipt) throw new Error('Input or active version differs from the preview receipt.');
  const [library, { lockRow, transaction }, { changeCatalogIn }] = await Promise.all([
    import('./library'), import('../card-link/transaction'), import('../timeline-sort/catalog'),
  ]);
  const staged = await previewFile(newsFile, library, 'replace', { revision:expected.newsRevision, fileHash:report.newsFileHash });
  try {
    return await transaction(async trx => {
      const newsPointer = await lockRow(trx, 'timeline_news_pointer', { id:1 });
      if (newsPointer.version !== expected.newsVersion || Number(newsPointer.revision) !== expected.newsRevision)
        throw new Error('The active news version changed before publication.');
      const news = await library.publishNewsImportIn(trx, actor, staged.version);
      const cards = await changeCatalogIn(trx, entry.version, expected.cardRevision, actor, entry);
      const current = await trx('timeline_catalog').where({id:1}).first('revision');
      return { ...report, published:{ news, cards:{ ...cards, revision:Number(current.revision) } } };
    });
  } catch (e) {
    await library.cancelNewsImport(actor, staged.version).catch(() => undefined);
    throw e;
  }
}

async function main() {
  if (!process.env.DB_URL) throw new Error('Set DB_URL explicitly before using the news importer.');
  const [mode, input, ...extra] = process.argv.slice(2);
  const withCards = mode === 'publish-with-cards';
  const edition = mode === 'preview-edition' || mode === 'publish-edition';
  if (!input || (edition ? extra.length !== (mode === 'publish-edition' ? 5 : 4) :
      extra.length !== (withCards ? 2 : 0) || !['preview', 'preview-replace', 'publish', 'publish-with-cards', 'cancel'].includes(mode))) {
    throw new Error('Usage: preview-edition|publish-edition <news.jsonl> <catalog.json> <base-news-version> <base-news-revision> <base-card-revision> [preview-receipt for publish] | preview|preview-replace <file.jsonl> | publish|cancel <version> | publish-with-cards <version> <catalog.json> <expected-card-revision>');
  }
  const [library, { db }] = await Promise.all([import('./library'), import('../db/knex')]);
  try {
    if (edition) {
      const [cardFile, newsVersion, newsRevision, cardRevision, receipt] = extra;
      console.log(JSON.stringify(await runEdition(input, cardFile, baseState.parse({newsVersion,newsRevision,cardRevision}), receipt)));
    } else if (mode === 'preview' || mode === 'preview-replace') {
      console.log(JSON.stringify(await previewFile(input, library, mode === 'preview' ? 'merge' : 'replace')));
    } else if (withCards) {
      const [{ transaction }, { inspectPlayerManifest, changeCatalogIn }, { checkReferences }] = await Promise.all([
        import('../card-link/transaction'), import('../timeline-sort/catalog'), import('../timeline-sort/media'),
      ]);
      const entry = await inspectPlayerManifest(db, JSON.parse(await readFile(extra[0], 'utf8')));
      const revision = z.coerce.number().int().positive().parse(extra[1]);
      const version = z.uuid().parse(input);
      await checkReferences(JSON.parse(entry.payload).cards);
      console.log(JSON.stringify(await transaction(async (trx) => {
        const news = await library.publishNewsImportIn(trx, actor, version);
        const active = await trx('timeline_news_pointer').where({ id: 1 }).first('version', 'revision');
        if (active?.version !== news.version || active.revision !== news.revision) throw new Error('The news library was changed after this import');
        const current = await trx('timeline_catalog').where({ id: 1 }).first('version');
        if (current?.version === entry.version) return { news, cards: { version: entry.version } };
        const cards = await changeCatalogIn(trx, entry.version, revision, actor, entry);
        return { news, cards };
      })));
    } else if (mode === 'publish') {
      console.log(JSON.stringify(await library.publishNewsImport(actor, z.uuid().parse(input))));
    } else {
      await library.cancelNewsImport(actor, z.uuid().parse(input));
    }
  } finally {
    await db.destroy();
  }
}

if (require.main === module) void main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
