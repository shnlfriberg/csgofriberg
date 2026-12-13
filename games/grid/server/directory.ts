import type { Knex } from 'knex';
import { HttpError } from '../../../server/src/middleware/common';
import {
  LOCAL_ID_MIN,
  directory,
  gridAttributes,
  gridRecord,
  type GridRecord,
} from '../../../server/src/services/gridRosterSource';

export {
  LOCAL_ID_MIN,
  directory,
  gridAttributes,
  gridRecord,
  type GridRecord,
};

export async function updateAccess(k: Knex.Transaction, records: GridRecord[]) {
  const existing = new Map((await k('grid_player_access')).map((r) => [Number(r.id), r]));
  const seen = new Set<number>();
  const inserts = [],
    enable: number[] = [],
    disable: number[] = [];
  for (const r of records) {
    const active = r.is_enabled && r.difficulties.includes('normal');
    const old = existing.get(r.id);
    if (seen.has(r.id) || (old && r.id >= LOCAL_ID_MIN && old.identity !== r.personKey))
      throw new HttpError(409, 'GRID_CONFLICT');
    seen.add(r.id);
    if (!old) inserts.push({ id: r.id, identity: r.personKey, enabled: active, generation: 0 });
    else if (active !== Boolean(old.enabled)) (active ? enable : disable).push(r.id);
  }
  for (const [id, r] of existing) if (!seen.has(id) && r.enabled) disable.push(id);
  for (let i = 0; i < inserts.length; i += 100)
    await k('grid_player_access').insert(inserts.slice(i, i + 100));
  for (let i = 0; i < enable.length; i += 500)
    await k('grid_player_access')
      .whereIn('id', enable.slice(i, i + 500))
      .update({ enabled: true });
  for (let i = 0; i < disable.length; i += 500)
    await k('grid_player_access')
      .whereIn('id', disable.slice(i, i + 500))
      .update({ enabled: false, generation: k.raw('generation + 1') });
}
