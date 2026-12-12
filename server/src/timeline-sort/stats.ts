import { db } from '../db/knex';
import { cached, invalidateCached } from '../services/queryCache';
import { HttpError } from '../middleware/common';
import { gameView, today } from './games';
import type { HandSize } from './rules';
export interface Filters {
  mode?: string;
  hand?: HandSize;
  scene?: string;
}
// Historical rounds retain the rule that produced their score, including seven-card games.
function snapshotRule(column: string) {
  return db.raw(
    db.client.config.client === 'pg'
      ? "cast(??::jsonb ->> 'rule' as integer) as rule"
      : "json_extract(??, '$.rule') as rule",
    [column],
  );
}
function history(owner: string | null, filters: Filters) {
  const q = db('timeline_games');
  if (owner !== null) {
    if (owner.startsWith('u:')) q.where({ user_id: Number(owner.slice(2)) });
    else q.where({ owner }).whereNull('user_id');
  }
  if (filters.mode) q.where({ mode: filters.mode });
  if (filters.hand) q.where({ size: filters.hand });
  if (filters.scene) q.where({ scene: filters.scene });
  return q;
}
async function aggregate(owner: string | null, filters: Filters) {
  const rows = await history(owner, filters)
    .whereIn('status', ['finished', 'abandoned'])
    .groupBy('scene', 'status')
    .select('scene', 'status')
    .count({ completed: 'id' })
    .sum({ score: 'score', positions: 'size', pairs: 'pairs' })
    .sum({ perfect: db.raw('case when score = size then 1 else 0 end') })
    .sum<Array<{
      scene: string; status: string; completed: number | string; perfect: number | string;
      score: number | string | null; positions: number | string; pairs: number | string | null; pairTotal: number | string;
    }>>({ pairTotal: db.raw('size * (size - 1) / 2') });
  const modes: Record<string, number> = {};
  let completed = 0, abandoned = 0, perfect = 0, score = 0, positions = 0, pairs = 0, pairTotal = 0;
  for (const row of rows) {
    const count = Number(row.completed);
    if (row.status === 'abandoned') {
      abandoned += count;
      continue;
    }
    modes[row.scene] = count;
    completed += count;
    perfect += Number(row.perfect);
    score += Number(row.score);
    positions += Number(row.positions);
    pairs += Number(row.pairs);
    pairTotal += Number(row.pairTotal);
  }
  return {
    completed,
    perfect,
    modes,
    abandoned,
    hitRate: positions ? score / positions : 0,
    pairRate: pairTotal ? pairs / pairTotal : 0,
    perfectRate: completed ? perfect / completed : 0,
  };
}
const summaryCacheKey = (owner: string, filters: Filters = {}) =>
  `timeline:summary:v1:${owner}:${filters.mode ?? 'all'}:${filters.hand ?? 'all'}:${filters.scene ?? 'all'}`;
const dailyBoardCacheKey = (day: string, mode: string, hand: HandSize = 5) =>
  `timeline:daily-board:v1:${day}:${mode}:${hand}`;
export async function invalidateTimelineSummary(owner: string, mode?: string, hand?: number, scene?: string) {
  const modes = mode ? ['all', mode] : ['all'];
  const hands = hand ? [undefined, hand] : [undefined];
  const scenes = scene ? ['all', scene] : ['all'];
  const keys: string[] = [];
  for (const m of modes) {
    for (const h of hands) {
      for (const s of scenes) {
        keys.push(summaryCacheKey(owner, { mode: m === 'all' ? undefined : m, hand: h as HandSize | undefined, scene: s === 'all' ? undefined : s }));
      }
    }
  }
  await invalidateCached(...keys);
}
export async function invalidateDailyBoard(day: string, mode: string, hand: HandSize = 5) {
  await invalidateCached(dailyBoardCacheKey(day, mode, hand));
}
export function summary(owner: string, filters: Filters = {}) {
  return cached(summaryCacheKey(owner, filters), 30, () => aggregate(owner, filters));
}
export async function statistics(owner: string, filters: Filters) {
  const key = `timeline:stats:v1:${filters.mode ?? 'all'}:${filters.hand ?? 'all'}:${filters.scene ?? 'all'}`;
  const [personal, global] = await Promise.all([
    summary(owner, filters),
    cached(key, 60, () => aggregate(null, filters)),
  ]);
  return { ...personal, global };
}
export async function replays(owner: string, filters: Filters, page: number) {
  const rows = await history(owner, filters)
    .whereIn('status', ['finished', 'abandoned', 'cancelled'])
    .orderBy('finished_at', 'desc')
    .orderBy('id', 'desc')
    .limit(16)
    .offset((page - 1) * 15)
    .select('id', 'scene', 'mode', 'status', 'score', 'size', 'size as hand', 'finished_at', 'series_result', snapshotRule('deck'));
  return {
    items: rows.slice(0, 15).map(({ series_result, ...row }) =>
      series_result ? { ...row, series: JSON.parse(series_result) } : row),
    hasNext: rows.length > 15,
  };
}
export async function replay(owner: string, id: string) {
  const row = await history(owner, {}).where({ id, status: 'finished' }).first();
  if (!row) throw new HttpError(404, 'GAME_NOT_FOUND');
  return gameView(row);
}
export async function dailyBoard(day: string, mode: string, hand: HandSize = 5) {
  const ttl = day === today() ? 20 : 3600;
  return cached(dailyBoardCacheKey(day, mode, hand), ttl, async () => {
    const rows = await db('timeline_games as g')
      .leftJoin('users as u', 'g.user_id', 'u.id')
      .leftJoin('guest_accounts as guest', function () {
        this.onNull('g.user_id').andOn('guest.guest_key', '=', db.raw('substr(g.owner, 3)'));
      })
      .whereNull('u.banned_at')
      .whereNull('guest.banned_at')
      .whereNotNull('g.slot')
      .where({ 'g.scene': 'daily', 'g.status': 'finished', 'g.day': day, 'g.mode': mode, 'g.size': hand })
      .where((q) => q.whereNull('g.user_id').orWhere('u.leaderboard_hidden', false))
      .orderBy('g.score', 'desc')
      .orderBy('g.finished_at', 'asc')
      .orderBy('g.id')
      .limit(100)
      .select('g.display_name as name', 'g.score', 'g.size', 'g.size as hand', snapshotRule('g.deck'));
    let rank = 0;
    return rows.map((r, i) => {
      if (!i || r.score !== rows[i - 1].score) rank = i + 1;
      return { ...r, rank };
    });
  });
}
