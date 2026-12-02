import { db } from '../db/knex';
import { HttpError } from '../middleware/common';
import { gameView } from './games';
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
function history(owner: string, filters: Filters) {
  const q = db('timeline_games');
  if (owner.startsWith('u:')) q.where({ user_id: Number(owner.slice(2)) });
  else q.where({ owner }).whereNull('user_id');
  if (filters.mode) q.where({ mode: filters.mode });
  if (filters.hand) q.where({ size: filters.hand });
  if (filters.scene) q.where({ scene: filters.scene });
  return q;
}
export async function summary(owner: string, filters: Filters = {}) {
  const row = await history(owner, filters)
    .where({ status: 'finished' })
    .first()
    .count({ completed: 'id' })
    .sum({ score: 'score', positions: 'size', pairs: 'pairs' })
    .sum({ perfect: db.raw('case when score = size then 1 else 0 end') })
    .sum({ pairTotal: db.raw('size * (size - 1) / 2') });
  const left = await history(owner, filters).where({ status: 'abandoned' }).count({ n: 'id' }).first();
  const completed = Number(row?.completed ?? 0),
    perfect = Number(row?.perfect ?? 0);
  return {
    completed,
    perfect,
    abandoned: Number(left?.n ?? 0),
    hitRate: row?.positions ? Number(row.score) / Number(row.positions) : 0,
    pairRate: row?.pairTotal ? Number(row.pairs) / Number(row.pairTotal) : 0,
    perfectRate: completed ? perfect / completed : 0,
  };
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
}
