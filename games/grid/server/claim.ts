import { gameSlot } from './rules';
import { lockRow, onCommit, transaction } from '../../../server/src/db/transaction';
import { invalidateGridPersonalStats } from './stats';
export function claimGrid(guestKey: string, userId: number) {
  return transaction(async (k) => {
    const owner = 'u:' + userId;
    await k('grid_games').whereIn('owner', ['g:' + guestKey, owner]).where({ mode: 'practice', finished: false })
      .where('expires_at', '<=', Date.now()).update({ slot: null, expires_at: null, left_at: null });
    const candidates = await k('grid_games')
      .where({ owner: 'g:' + guestKey })
      .orderBy('id')
      .select('id', 'slot', 'mode', 'day', 'difficulty');
    if (!candidates.length) return 0;

    // Lock all involved grid_games rows (both guest rows and any colliding user slot rows) in deterministic id order.
    const targetSlots = candidates
      .filter((r) => r.slot)
      .map((r) => gameSlot(owner, r.mode, r.day, r.difficulty));
    const colliding = targetSlots.length
      ? await k('grid_games').whereIn('slot', targetSlots).select('id')
      : [];
    const lockIds = [...new Set([...candidates.map((r) => r.id), ...colliding.map((r) => r.id)])].sort();
    for (const id of lockIds) await lockRow(k, 'grid_games', { id });

    let claimed = 0;
    for (const { id } of candidates) {
      const row = await k('grid_games').where({ id, owner: 'g:' + guestKey }).first();
      if (!row) continue;
      claimed++;
      let slot = row.slot ? gameSlot(owner, row.mode, row.day, row.difficulty) : null;
      if (slot) {
        const other = await k('grid_games').where({ slot }).first();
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
    if (claimed > 0) onCommit(k, () => invalidateGridPersonalStats('g:' + guestKey, owner));
    return claimed;
  });
}
