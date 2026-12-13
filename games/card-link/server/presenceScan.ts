import type { Knex } from 'knex';

export const activeMatchStatuses = ['waiting', 'preparing', 'playing', 'roundOver'];
const batchSize = 100;

export function presencePage(reader: Knex, cursor?: string) {
  const query = reader('card_matches').whereIn('scene', ['friend', 'ranked'])
    .whereIn('status', activeMatchStatuses).orderBy('id').limit(batchSize);
  if (cursor) query.where('id', '>', cursor);
  return query.select('id');
}

export async function forEachPresenceBatch(reader: Knex, processBatch: (ids: string[]) => Promise<void>) {
  let cursor: string | undefined;
  for (;;) {
    const rows = await presencePage(reader, cursor);
    if (!rows.length) return;
    const ids = rows.map((row) => String(row.id));
    await processBatch(ids);
    if (ids.length < batchSize) return;
    cursor = ids[ids.length - 1];
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
