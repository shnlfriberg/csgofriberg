import { db } from '../db/knex';
import { DIFFICULTY_LEVELS } from '../difficulties';
import { userNameFromUsername } from '../middleware/auth';
import { cached } from './queryCache';
import { rankCacheKey } from './statsCache';

export type LeaderboardMode = 'single' | 'multi' | 'turtle-soup';

export const LEADERBOARD_TOP_LIMIT = 100;

export interface LeaderboardEntry {
  id: number;
  displayId: string;
  total: number;
  wins: number;
  winRate: number;
  avgGuesses: number | null;
}

export interface CachedLeaderboard {
  top: LeaderboardEntry[];
  totalRanked: number;
}

export function leaderboardCacheKey(mode: LeaderboardMode, difficulty: string): string {
  return `leaderboard:v2:${mode}:${difficulty}`;
}

export function allLeaderboardCacheKeys(): string[] {
  return DIFFICULTY_LEVELS.flatMap((difficulty) => [
    leaderboardCacheKey('single', difficulty.key),
    leaderboardCacheKey('multi', difficulty.key),
    leaderboardCacheKey('turtle-soup', difficulty.key),
  ]);
}

export function compareLeaderboardEntries(
  a: Pick<LeaderboardEntry, 'id' | 'wins' | 'winRate' | 'total'>,
  b: Pick<LeaderboardEntry, 'id' | 'wins' | 'winRate' | 'total'>,
): number {
  return b.wins - a.wins || b.winRate - a.winRate || b.total - a.total || a.id - b.id;
}

export async function loadTopLeaderboard(
  mode: LeaderboardMode,
  difficulty: string,
): Promise<CachedLeaderboard> {
  return cached(leaderboardCacheKey(mode, difficulty), 60, async () => {
    const isMulti = mode === 'multi';
    const variant = mode === 'turtle-soup' ? 'turtle-soup' : 'classic';
    const winsExpr = isMulti
      ? 'sum(case when mp.is_winner then 1 else 0 end)'
      : "sum(case when g.status = 'won' then 1 else 0 end)";
    const orderExpr = `${winsExpr} desc, case when ${winsExpr} > 0 then -count(*) else count(*) end desc, u.id asc`;

    const rows = isMulti
      ? await db('match_records as m')
        .join('match_players as mp', 'mp.match_id', 'm.id')
        .join('users as u', 'u.id', 'mp.user_id')
        .where('u.leaderboard_hidden', false)
        .where('m.db_type', difficulty)
        .where('m.game_mode', 'classic')
        .groupBy('u.id', 'u.username')
        .select('u.id', 'u.username')
        .count({ total: '*' })
        .sum({ wins: db.raw('case when mp.is_winner then 1 else 0 end') })
        .orderByRaw(orderExpr)
        .limit(LEADERBOARD_TOP_LIMIT)
      : await db('games as g')
        .join('users as u', 'u.id', 'g.user_id')
        .where('u.leaderboard_hidden', false)
        .where('g.mode', difficulty)
        .where('g.variant', variant)
        .whereNot('g.status', 'playing')
        .groupBy('u.id', 'u.username')
        .select('u.id', 'u.username')
        .count({ total: '*' })
        .sum({ wins: db.raw("case when g.status = 'won' then 1 else 0 end") })
        .avg({
          avgGuesses: db.raw("case when g.status = 'won' then ? else null end", [
            mode === 'turtle-soup'
              ? db.raw('coalesce(??, 0) + ??', ['g.question_count', 'g.guess_count'])
              : db.ref('g.guess_count'),
          ]),
        })
        .orderByRaw(orderExpr)
        .limit(LEADERBOARD_TOP_LIMIT);

    const top: LeaderboardEntry[] = (rows as any[])
      .map((row) => {
        const total = Number(row.total);
        const wins = Number(row.wins ?? 0);
        return {
          id: Number(row.id),
          displayId: userNameFromUsername(row.username),
          total,
          wins,
          winRate: total ? wins / total : 0,
          avgGuesses: isMulti || row.avgGuesses == null ? null : Number(row.avgGuesses),
        };
      })
      .sort(compareLeaderboardEntries);

    let totalRanked = top.length;
    if (top.length >= LEADERBOARD_TOP_LIMIT) {
      const countRow = isMulti
        ? await db('match_records as m')
          .join('match_players as mp', 'mp.match_id', 'm.id')
          .join('users as u', 'u.id', 'mp.user_id')
          .where('u.leaderboard_hidden', false)
          .where('m.db_type', difficulty)
          .where('m.game_mode', 'classic')
          .countDistinct({ count: 'u.id' })
          .first()
        : await db('games as g')
          .join('users as u', 'u.id', 'g.user_id')
          .where('u.leaderboard_hidden', false)
          .where('g.mode', difficulty)
          .where('g.variant', variant)
          .whereNot('g.status', 'playing')
          .countDistinct({ count: 'u.id' })
          .first();
      totalRanked = Number(countRow?.count ?? top.length);
    }

    return { top, totalRanked };
  }, { localTtlMs: 10_000, staleSeconds: 300 });
}

export async function countPublicUsersAhead(
  mode: LeaderboardMode,
  difficulty: string,
  own: Pick<LeaderboardEntry, 'id' | 'wins' | 'total'>,
): Promise<number> {
  const isMulti = mode === 'multi';
  const base = isMulti
    ? db('match_records as m')
      .join('match_players as mp', 'mp.match_id', 'm.id')
      .join('users as u', 'u.id', 'mp.user_id')
      .where('u.leaderboard_hidden', false)
      .whereNot('u.id', own.id)
      .where('m.db_type', difficulty)
      .where('m.game_mode', 'classic')
      .groupBy('u.id')
      .select('u.id')
      .count({ total: '*' })
      .sum({ wins: db.raw('case when mp.is_winner then 1 else 0 end') })
    : db('games as g')
      .join('users as u', 'u.id', 'g.user_id')
      .where('u.leaderboard_hidden', false)
      .whereNot('u.id', own.id)
      .where('g.mode', difficulty)
      .where('g.variant', mode === 'turtle-soup' ? 'turtle-soup' : 'classic')
      .whereNot('g.status', 'playing')
      .groupBy('u.id')
      .select('u.id')
      .count({ total: '*' })
      .sum({ wins: db.raw("case when g.status = 'won' then 1 else 0 end") });

  const totalCmp = own.wins > 0 ? '<' : '>';
  const row = await db
    .from(base.as('lb'))
    .where((qb) => {
      qb.where('lb.wins', '>', own.wins)
        .orWhere((qb2) => {
          qb2.where('lb.wins', own.wins).andWhere('lb.total', totalCmp, own.total);
        })
        .orWhere((qb3) => {
          qb3.where('lb.wins', own.wins)
            .andWhere('lb.total', own.total)
            .andWhere('lb.id', '<', own.id);
        });
    })
    .count({ count: '*' })
    .first();
  return Number(row?.count ?? 0);
}

export async function getPublicUserLeaderboardRank(
  mode: LeaderboardMode,
  difficulty: string,
  userId: number,
): Promise<number | null> {
  const isMulti = mode === 'multi';
  const ownRow = isMulti
    ? await db('match_records as m')
      .join('match_players as mp', 'mp.match_id', 'm.id')
      .join('users as u', 'u.id', 'mp.user_id')
      .where('u.id', userId)
      .where('u.leaderboard_hidden', false)
      .where('m.db_type', difficulty)
      .where('m.game_mode', 'classic')
      .groupBy('u.id')
      .select('u.id')
      .count({ total: '*' })
      .sum({ wins: db.raw('case when mp.is_winner then 1 else 0 end') })
      .first()
    : await db('games as g')
      .join('users as u', 'u.id', 'g.user_id')
      .where('u.id', userId)
      .where('u.leaderboard_hidden', false)
      .where('g.mode', difficulty)
      .where('g.variant', mode === 'turtle-soup' ? 'turtle-soup' : 'classic')
      .whereNot('g.status', 'playing')
      .groupBy('u.id')
      .select('u.id')
      .count({ total: '*' })
      .sum({ wins: db.raw("case when g.status = 'won' then 1 else 0 end") })
      .first();

  if (!ownRow) return null;
  const total = Number(ownRow.total);
  if (!total) return null;
  const wins = Number(ownRow.wins ?? 0);
  const countAhead = () => countPublicUsersAhead(mode, difficulty, { id: userId, wins, total });
  const rank = await cached(rankCacheKey(`u:${userId}`, mode, difficulty), 15, async () => ({
    wins, total, ahead: await countAhead(),
  }));
  return 1 + (rank.wins === wins && rank.total === total ? rank.ahead : await countAhead());
}
