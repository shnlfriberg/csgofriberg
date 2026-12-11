import type { Knex } from 'knex';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { HttpError } from '../middleware/common';
import { careerSchema, hasReversedExactDates, type Career } from './careers';
import { mergeCareer, requiresCareerReview, sameCareerData } from './careerSync';
import { lockRow, transaction } from './transaction';

const fileRow = z.object({
  playerId: z.number().int().positive(),
  nickname: z.string().min(1).max(64),
  career_revision: z.number().int().nonnegative(),
  career: careerSchema.nullable(),
  _scraped_career: careerSchema.optional(),
  _crawl_status: z.string().optional(),
});
export const careerFileSchema = z.array(fileRow).min(1).max(1000)
  .refine(rows => new Set(rows.map(r => r.playerId)).size === rows.length);

interface CareerImport {
  career?: Career | null;
  career_revision?: number;
  _scraped_career?: Career;
  _crawl_status?: string;
}

export async function queueImportedCareer(trx: Knex.Transaction, id: number, input: CareerImport,
  stored: { revision: number; career: Career } | undefined, userId: number) {
  const observation = input._scraped_career;
  const incoming = observation ?? input.career;
  const previous = stored?.career ?? null;
  if ((input._crawl_status && input._crawl_status !== 'success') || !incoming ||
      (observation && !observation.tenures.length) || (previous && sameCareerData(previous, incoming))) return 'unchanged';
  const merged = mergeCareer(previous, incoming, !observation);
  if (!requiresCareerReview(previous, merged)) return 'unchanged';
  const expected = stored ? (input.career_revision ?? stored.revision) : 0;
  const source = observation ? 'scraper:json-import' : `admin:${userId}:json-import`;
  const stale = previous && (incoming.personKey !== previous.personKey || incoming.observedAt < previous.observedAt);
  const status = expected !== (stored?.revision ?? 0) || merged.conflict || stale || hasReversedExactDates(merged.career) ||
    (previous?.locked && observation) ? 'conflict' : 'pending';
  const payload = JSON.stringify(merged.career);
  const values = { player_id: id, expected_revision: expected, source, status, payload };
  if (await trx('card_career_reviews').where(values).first('id')) return 'alreadyQueued';
  await trx('card_career_reviews').insert({ ...values, id: randomUUID(), created_at: Date.now() });
  return status;
}

export async function importCareerFile(rows: z.infer<typeof careerFileSchema>, userId: number) {
  return transaction(async trx => {
    await lockRow(trx, 'card_catalog', { id: 1 });
    const players = await trx('players as p').leftJoin('card_careers as c', 'p.id', 'c.player_id')
      .whereIn('p.id', rows.map(r => r.playerId)).select('p.id', 'p.nickname', 'c.payload', 'c.revision');
    const byId = new Map(players.map(p => [Number(p.id), p]));
    const totals = { pending: 0, conflict: 0, unchanged: 0, alreadyQueued: 0 };
    for (const row of rows) {
      const player = byId.get(row.playerId);
      if (!player || player.nickname !== row.nickname) throw new HttpError(409, 'PLAYER_TARGET_MISMATCH');
      const stored = player.payload ? { revision: Number(player.revision), career: JSON.parse(player.payload) as Career } : undefined;
      totals[await queueImportedCareer(trx, row.playerId, row, stored, userId)]++;
    }
    return totals;
  });
}
