import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';

const actor = 'local-cli';

async function* readLines(path: string, maxLength: number) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  for await (const chunk of createReadStream(path)) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');
    pending = lines.pop() ?? '';
    if (pending.length > maxLength) throw new Error('A JSONL input line exceeds the maximum size.');
    yield* lines;
  }
  pending += decoder.decode();
  if (pending) yield pending;
}

async function previewFile(path: string, library: typeof import('./library'), mode: 'merge' | 'replace') {
  const { appendNewsChunk, beginNewsImport, cancelNewsImport, newsLibraryInfo,
    previewNewsImport, NEWS_CHUNK_BYTES, NEWS_CHUNK_ROWS } = library;
  const { revision } = await newsLibraryInfo();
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
    for await (const line of readLines(path, NEWS_CHUNK_BYTES)) {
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
    return await previewNewsImport(actor, version, chunk);
  } catch (e) {
    await cancelNewsImport(actor, version).catch(() => undefined);
    throw e;
  }
}

async function main() {
  if (!process.env.DB_URL) throw new Error('Set DB_URL explicitly before using the news importer.');
  const [mode, input, ...extra] = process.argv.slice(2);
  const withCards = mode === 'publish-with-cards';
  if (!input || extra.length !== (withCards ? 2 : 0) || !['preview', 'preview-replace', 'publish', 'publish-with-cards', 'cancel'].includes(mode)) {
    throw new Error('Usage: preview|preview-replace <file.jsonl> | publish|cancel <version> | publish-with-cards <version> <catalog.json> <expected-card-revision>');
  }
  const [library, { db }] = await Promise.all([import('./library'), import('../db/knex')]);
  try {
    if (mode === 'preview' || mode === 'preview-replace') {
      console.log(JSON.stringify(await previewFile(input, library, mode === 'preview' ? 'merge' : 'replace')));
    } else if (withCards) {
      const [{ transaction }, { inspectManifest, changeCatalogIn }, { checkReferences }] = await Promise.all([
        import('../card-link/transaction'), import('../timeline-sort/catalog'), import('../timeline-sort/media'),
      ]);
      const entry = inspectManifest(JSON.parse(await readFile(extra[0], 'utf8')));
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

void main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
