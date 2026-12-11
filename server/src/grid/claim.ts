import { gameSlot } from './rules';
import { lockRow, transaction } from '../card-link/transaction';
export function claimGrid(guestKey: string, userId: number) {
  return transaction(async (k) => {
    await lockRow(k, 'grid_catalog', { id: 1 });
    const owner = 'u:' + userId;
    await k('grid_games').whereIn('owner', ['g:' + guestKey, owner]).where({ mode: 'practice', finished: false })
      .where('expires_at', '<=', Date.now()).update({ slot: null, expires_at: null, left_at: null });
    const rows = await k('grid_games')
      .where({ owner: 'g:' + guestKey })
      .orderBy('id')
      .select('id');
    for (const { id } of rows) {
      const row = await lockRow(k, 'grid_games', { id, owner: 'g:' + guestKey });
      if (!row) continue;
      let slot = row.slot ? gameSlot(owner, row.mode, row.day, row.difficulty) : null;
      if (slot) {
        const other = await lockRow(k, 'grid_games', { slot });
        if (other) {
          if (row.finished && !other.finished) {
            await k('grid_games').where({ id: other.id }).update({ slot: null, finished: true });
          } else slot = null;
        }
      }
      await k('grid_games')
        .where({ id })
        .update({ owner, slot, finished: Boolean(row.finished || (row.mode === 'daily' && !slot)),
          ...(!slot ? { expires_at: null, left_at: null } : {}) });
    }
    return rows.length;
  });
}
