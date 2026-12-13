import type { Knex } from 'knex';
import { HttpError } from '../../../server/src/middleware/common';
import { randomRoomCode, ROOM_CODE_PATTERN } from '../../../server/src/rooms/kernel/codes';

interface Invite { code: string; revision: number }

// Call with the room row locked. Both the lookup column and saved room view change together.
export async function upgradeRoomCode(trx: Knex.Transaction, row: { id: string; code: string }, room: Invite) {
  const valid = ROOM_CODE_PATTERN.test(row.code);
  if (valid && room.code === row.code) return;
  for (let attempt = 0; attempt < 50; attempt++) {
    const code = valid ? row.code : randomRoomCode();
    const revision = room.revision + 1;
    try {
      // A savepoint keeps PostgreSQL's outer transaction usable after a code collision.
      await trx.transaction(savepoint => savepoint('timeline_rooms').where({ id: row.id })
        .update({ code, payload: JSON.stringify({ ...room, code, revision }) }));
      Object.assign(room, { code, revision });
      return;
    } catch (error) {
      const e = error as { code?: string; errcode?: number };
      if (e.code !== '23505' && e.code !== 'SQLITE_CONSTRAINT_UNIQUE' && e.errcode !== 2067) throw error;
    }
  }
  throw new HttpError(503, 'ROOM_ID_EXHAUSTED');
}

export async function upgradeTimelineRoomCodes(k: Knex) {
  for (;;) {
    const count = await k.transaction(async trx => {
      const batch = await trx('timeline_rooms').whereRaw('length(code) <> 5')
        .orderBy('id').limit(100).forUpdate().select('id', 'code', 'payload');
      for (const row of batch) await upgradeRoomCode(trx, row, JSON.parse(row.payload));
      return batch.length;
    });
    if (count < 100) return;
  }
}
