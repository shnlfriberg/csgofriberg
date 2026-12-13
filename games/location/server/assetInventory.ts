import fs from 'node:fs/promises';
import path from 'node:path';
import { db } from '../../../server/src/db/knex';
import { redis, redisKey } from '../../../server/src/redis';
import { assetDirectory } from './assets';

const PAGE_SIZE = 200;
const REDIS_BATCH_SIZE = 100;

const tableCursors: ReadonlyArray<{ table: string; pk: readonly string[] }> = [
  { table: 'location_maps', pk: ['id'] },
  { table: 'location_questions', pk: ['id'] },
  { table: 'location_capture_drafts', pk: ['id'] },
  { table: 'location_versions', pk: ['key'] },
  { table: 'location_daily', pk: ['date'] },
  { table: 'location_progress', pk: ['identity_key', 'date', 'difficulty'] },
  { table: 'location_results', pk: ['game_id', 'identity_key'] },
  { table: 'location_submissions', pk: ['id'] },
  { table: 'location_replay_snapshots', pk: ['hash'] },
  { table: 'location_result_outbox', pk: ['game_id'] },
];

export async function referencedAssetUrls(): Promise<Set<string>> {
  const urls = new Set<string>();
  const scan = (payload: string) => {
    for (const match of payload.matchAll(/\/location-assets\/[a-f0-9-]{36}(?:-thumb)?\.webp/g)) urls.add(match[0]);
  };
  for (const { table, pk } of tableCursors) {
    // Stream rows in bounded keyset pages; historical snapshots count as live references.
    let cursor: string[] | null = null;
    for (;;) {
      let query = db(table).select([...pk, 'payload']);
      if (cursor) {
        if (pk.length === 1) {
          query = query.where(pk[0], '>', cursor[0]);
        } else {
          const prev = cursor;
          query = query.where(pk[0], '>=', prev[0]).where((builder) => {
            for (let i = 0; i < pk.length; i++) {
              builder.orWhere((sub) => {
                for (let j = 0; j < i; j++) sub.where(pk[j], prev[j]);
                sub.where(pk[i], '>', prev[i]);
              });
            }
          });
        }
      }
      for (const col of pk) query = query.orderBy(col, 'asc');
      const rows = await query.limit(PAGE_SIZE);
      for (const row of rows) scan(row.payload);
      if (rows.length < PAGE_SIZE) break;
      const last = rows[rows.length - 1];
      cursor = pk.map((col) => String(last[col]));
    }
  }
  const client = redis();
  if (client) {
    const flushBatch = async (keys: string[]) => {
      if (!keys.length) return;
      const tx = client.multi();
      for (const key of keys) tx.type(key);
      const types = await tx.exec();
      const stringKeys: string[] = [];
      for (let i = 0; i < keys.length; i++) {
        if (types && String(types[i]) === 'string') stringKeys.push(keys[i]);
      }
      if (!stringKeys.length) return;
      const values = await client.mGet(stringKeys);
      for (const raw of values) {
        if (typeof raw === 'string') scan(raw);
      }
    };
    const batch: string[] = [];
    for await (const keys of client.scanIterator({ MATCH: redisKey('location:*'), COUNT: REDIS_BATCH_SIZE })) {
      for (const key of keys) {
        batch.push(key);
        if (batch.length >= REDIS_BATCH_SIZE) {
          await flushBatch(batch.splice(0, REDIS_BATCH_SIZE));
        }
      }
    }
    if (batch.length) await flushBatch(batch);
  }
  return urls;
}

// Inspection only. Never automatically delete old uploads or historical assets.
export async function assetInventory() {
  const referenced = await referencedAssetUrls();
  const files = await fs.readdir(assetDirectory).catch(() => [] as string[]);
  const items = [];
  for (const file of files) {
    if (!/^[a-f0-9-]{36}(?:-thumb)?\.webp$/.test(file)) continue;
    const url = `/location-assets/${file}`;
    const stat = await fs.stat(path.join(assetDirectory, file));
    items.push({ url, bytes: stat.size, modifiedAt: stat.mtimeMs,
      state: referenced.has(url) ? 'referenced' : stat.mtimeMs > Date.now() - 7 * 86400000 ? 'staged' : 'quarantine-candidate' });
  }
  return { items, policy: 'report-only; preserve historical and active-game references; seven-day grace' };
}
