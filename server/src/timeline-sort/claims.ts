import { transaction, lockRow } from '../card-link/transaction';
import { slotMode } from './games';
// The site's existing authenticated claim flow validates ownership of the guest cookie.
export async function claimTimeline(guestKey: string, userId: number, name: string) {
  return transaction(async (trx) => {
    const owner = 'u:' + userId,
      guest = 'g:' + guestKey;
    await lockRow(trx, 'timeline_catalog', { id: 1 });
    const rows = await trx('timeline_games').where({ owner: guest }).whereNull('user_id');
    for (const row of rows) {
      // The room keeps the original seat until reveal. A claimed seat remains private.
      const patch: Record<string, unknown> = { user_id: userId, display_name: name };
      if (row.scene !== 'friend' || ['abandoned', 'finished', 'cancelled'].includes(row.status)) patch.owner = owner;
      if (row.slot) {
        const slot = [owner, row.scene, slotMode(row.mode, row.size), row.day].join('|');
        const other = await lockRow(trx, 'timeline_games', { slot });
        const earlierDaily =
          row.scene === 'daily' &&
          row.status === 'finished' &&
          other &&
          (other.status !== 'finished' || Number(row.finished_at) < Number(other.finished_at));
        if (earlierDaily) {
          const displaced: Record<string, unknown> = { slot: null };
          if (other.status === 'playing') {
            displaced.status = 'abandoned';
            displaced.finished_at = Date.now();
          }
          await trx('timeline_games').where({ id: other.id }).update(displaced);
        }
        if (!other || earlierDaily) patch.slot = slot;
        else {
          // Both completed histories survive. Only the first effective daily submission ranks.
          patch.slot = null;
          if (row.status === 'playing') {
            patch.status = 'abandoned';
            patch.finished_at = Date.now();
          }
        }
      }
      await trx('timeline_games').where({ id: row.id }).update(patch);
    }
    return rows.length;
  });
}
