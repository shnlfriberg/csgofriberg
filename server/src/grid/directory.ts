import type { Knex } from 'knex';
import { z } from 'zod';
import type { Career } from '../card-link/careers';
import { HttpError } from '../middleware/common';

export const LOCAL_ID_MIN = 1_000_000_000;
export const gridAttributes = z
  .object({
    nickname: z.string().trim().min(1).max(64),
    nationality: z.string().max(100),
    region: z.string().max(80),
    team: z.string().max(150),
    team_history: z.array(z.string().trim().min(1).max(150)).max(500),
    age: z.number().int().min(0).max(120),
    role: z.string().trim().min(1).max(60),
    major_championships: z.number().int().nonnegative(),
    major_appearances: z.number().int().nonnegative(),
    difficulties: z.array(z.enum(['beginner', 'normal'])).max(2),
    is_active: z.boolean(),
    is_enabled: z.boolean(),
  })
  .strict();
export const gridRecord = gridAttributes.extend({
  id: z.number().int().positive().max(2147483647),
  personKey: z.string().min(1).max(250),
  teamEvidence: z.record(z.string(), z.object({ value: z.string(), source: z.url({ protocol: /^https?$/ }).optional() })).optional(),
});
export type GridRecord = z.infer<typeof gridRecord>;

export async function directory(k: Knex, records?: GridRecord[]): Promise<GridRecord[]> {
  if (records) {
    const master = new Set(
      (await k('players').where({ is_enabled: true }).select('id')).map((r) => Number(r.id)),
    );
    return records.map((r) => (r.id < LOCAL_ID_MIN && !master.has(r.id) ? { ...r, is_enabled: false } : r));
  }
  const rows = await k('players as p')
    .leftJoin('card_careers as c', 'c.player_id', 'p.id')
    .orderBy('p.id')
    .select('p.*', 'c.payload');
  const levels = new Map<number, ('beginner' | 'normal')[]>();
  for (const r of await k('player_difficulties')
    .whereIn('difficulty_key', ['beginner', 'normal'])
    .orderBy('difficulty_key'))
    levels.set(r.player_id, [...(levels.get(r.player_id) ?? []), r.difficulty_key]);
  return rows.map((r) => {
    const c: Career | null = r.payload ? JSON.parse(r.payload) : null;
    const teams: NonNullable<GridRecord['teamEvidence']> = Object.create(null);
    for (const t of c?.tenures ?? [])
      if (t.status === 'active' || (t.verified && ['standin', 'loan', 'trial'].includes(t.status)))
        teams[t.teamId] = { value: t.team, source: t.source };
    return {
      id: Number(r.id),
      nickname: r.nickname,
      nationality: r.nationality ?? '',
      region: r.region ?? '',
      team: r.team ?? '',
      team_history: Object.keys(teams),
      teamEvidence: teams,
      age: Number(r.age),
      role: r.role,
      major_championships: Number(r.major_championships),
      major_appearances: Number(r.major_appearances),
      difficulties: levels.get(r.id) ?? [],
      is_active: Boolean(r.is_active),
      is_enabled: Boolean(r.is_enabled),
      personKey: c?.personKey || 'player:' + r.id,
    };
  });
}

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
