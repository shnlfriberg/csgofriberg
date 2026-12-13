import { jsonTextExpr } from '../../../server/src/db/dialect';
import { db } from '../../../server/src/db/knex';
import { cached, invalidateCached } from '../../../server/src/services/queryCache';
import { HttpError } from '../../../server/src/middleware/common';
import { gameView, today } from './games';
import type { HandSize } from './rules';
export interface Filters {
  mode?: string;
  hand?: HandSize;
  scene?: string;
}
// Historical rounds retain the rule that produced their score, including seven-card games.
function snapshotRule(column: string) {
  return db.raw(`${jsonTextExpr(db, '??', 'rule', 'integer')} as rule`, [column]);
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
export const TIMELINE_GLOBAL_STATS_CACHE_KEY = 'timeline:stats:global:v2:grouped';
const summaryCacheKey = (owner: string) => `timeline:summary:v2:${owner}`;
const dailyBoardCacheKey = (day: string, mode: string, hand: HandSize = 5) =>
  `timeline:daily-board:v1:${day}:${mode}:${hand}`;

interface TimelineBucket {
  mode: string;
  size: number;
  scene: string;
  status: string;
  completed: number;
  perfect: number;
  score: number;
  positions: number;
  pairs: number;
  pairTotal: number;
}

async function loadGroupedBuckets(owner: string | null): Promise<TimelineBucket[]> {
  const rows = await history(owner, {})
    .whereIn('status', ['finished', 'abandoned'])
    .groupBy('mode', 'size', 'scene', 'status')
    .select('mode', 'size', 'scene', 'status')
    .count({ completed: '*' })
    .sum({ score: 'score', positions: 'size', pairs: 'pairs' })
    .sum({ perfect: db.raw('case when score = size then 1 else 0 end') })
    .sum<Array<{
      mode: string; size: number | string; scene: string; status: string;
      completed: number | string; perfect: number | string;
      score: number | string | null; positions: number | string;
      pairs: number | string | null; pairTotal: number | string;
    }>>({ pairTotal: db.raw('size * (size - 1) / 2') });
  return rows.map((row) => ({
    mode: row.mode,
    size: Number(row.size),
    scene: row.scene,
    status: row.status,
    completed: Number(row.completed),
    perfect: Number(row.perfect),
    score: Number(row.score ?? 0),
    positions: Number(row.positions ?? 0),
    pairs: Number(row.pairs ?? 0),
    pairTotal: Number(row.pairTotal ?? 0),
  }));
}

function summarizeBuckets(buckets: TimelineBucket[], filters: Filters) {
  const modes: Record<string, number> = {};
  let completed = 0, abandoned = 0, perfect = 0, score = 0, positions = 0, pairs = 0, pairTotal = 0;
  for (const row of buckets) {
    if (filters.mode && row.mode !== filters.mode) continue;
    if (filters.hand && row.size !== filters.hand) continue;
    if (filters.scene && row.scene !== filters.scene) continue;
    if (row.status === 'abandoned') {
      abandoned += row.completed;
      continue;
    }
    modes[row.scene] = (modes[row.scene] ?? 0) + row.completed;
    completed += row.completed;
    perfect += row.perfect;
    score += row.score;
    positions += row.positions;
    pairs += row.pairs;
    pairTotal += row.pairTotal;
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

export async function invalidateTimelineSummary(owner: string, _mode?: string, _hand?: number, _scene?: string) {
  await invalidateCached(summaryCacheKey(owner), `room-player-performance:${owner}`);
}
export async function invalidateDailyBoard(day: string, mode: string, hand: HandSize = 5) {
  await invalidateCached(dailyBoardCacheKey(day, mode, hand));
}
export async function summary(owner: string, filters: Filters = {}) {
  const buckets = await cached(summaryCacheKey(owner), 60, () => loadGroupedBuckets(owner));
  return summarizeBuckets(buckets, filters);
}
export async function statistics(owner: string, filters: Filters) {
  const [personalBuckets, globalBuckets] = await Promise.all([
    cached(summaryCacheKey(owner), 60, () => loadGroupedBuckets(owner)),
    cached(TIMELINE_GLOBAL_STATS_CACHE_KEY, 120, () => loadGroupedBuckets(null), {
      localTtlMs: 15_000,
      staleSeconds: 600,
    }),
  ]);
  return { ...summarizeBuckets(personalBuckets, filters), global: summarizeBuckets(globalBuckets, filters) };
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
const MIN_DAILY_BOARD_DATE = '2024-01-01';

export async function dailyBoard(day: string, mode: string, hand: HandSize = 5) {
  const currentDay = today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < MIN_DAILY_BOARD_DATE || day > currentDay) {
    throw new HttpError(400, 'VALIDATION_FAILED');
  }
  const ttl = day === currentDay ? 20 : 3600;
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
  }, { localTtlMs: 10_000, staleSeconds: day === currentDay ? 120 : 3600 });
}
