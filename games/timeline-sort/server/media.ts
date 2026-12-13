import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { db } from '../../../server/src/db/knex';
import { HttpError } from '../../../server/src/middleware/common';
import type { SourceCard } from './rules';
export async function storeThumbnail(content: string, actor: string) {
  const bytes = Buffer.from(content, 'base64');
  if (bytes.length > 2 * 1024 * 1024) throw new HttpError(413, 'PAYLOAD_TOO_LARGE');
  let buffer: Buffer;
  try {
    const image = sharp(bytes, { limitInputPixels: 4000000, animated: false });
    const meta = await image.metadata();
    if (!meta.format || !['jpeg', 'png', 'webp'].includes(meta.format)) throw Error();
    buffer = await image
      .rotate()
      .resize(160, 160, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
  } catch {
    throw new HttpError(400, 'VALIDATION_FAILED');
  }
  const hash = createHash('sha256').update(buffer).digest('hex');
  await db('timeline_media')
    .insert({ hash, bytes: buffer, actor, created_at: Date.now() })
    .onConflict('hash')
    .ignore();
  return { approved_image: hash };
}
export async function checkReferences(cards: SourceCard[]) {
  const hashes = [...new Set(cards.flatMap((c) => (c.approved_image ? [c.approved_image] : [])))];
  const ids = [...new Set(cards.flatMap((c) => c.player_ids ?? []))];
  for (const [table, column, values] of [
    ['timeline_media', 'hash', hashes],
    ['players', 'id', ids],
  ] as const) {
    for (let offset = 0; offset < values.length; offset += 200) {
      const batch = values.slice(offset, offset + 200);
      const found = await db(table).whereIn(column, batch).pluck(column);
      const present = new Set(found.map(String));
      const missing = batch.filter((v) => !present.has(String(v)));
      if (missing.length)
        throw new HttpError(400, 'VALIDATION_FAILED', { field: column, missing: missing.slice(0, 20) });
    }
  }
}
