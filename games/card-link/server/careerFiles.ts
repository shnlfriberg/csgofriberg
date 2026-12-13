import { z } from 'zod';
import { HttpError } from '../../../server/src/middleware/common';
import { careerSchema, queueImportedCareer, type Career } from '../../../server/src/services/playerCareers';
import { lockRow, transaction } from './transaction';

export { queueImportedCareer };

const fileRow = z.object({
  playerId: z.number().int().positive(),
  nickname: z.string().min(1).max(64),
  career_revision: z.number().int().nonnegative(),
  career: careerSchema.nullable(),
  _scraped_career: careerSchema.optional(),
  _crawl_status: z.string().optional(),
});
export const careerFileSchema = z.array(fileRow).min(1).max(1000)
  .refine((rows) => new Set(rows.map((r) => r.playerId)).size === rows.length);

export async function importCareerFile(rows: z.infer<typeof careerFileSchema>, userId: number) {
  return transaction(async (trx) => {
    await lockRow(trx, 'card_catalog', { id: 1 });
    const players = await trx('players as p').leftJoin('card_careers as c', 'p.id', 'c.player_id')
      .whereIn('p.id', rows.map((r) => r.playerId)).select('p.id', 'p.nickname', 'c.payload', 'c.revision');
    const byId = new Map(players.map((p) => [Number(p.id), p]));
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
