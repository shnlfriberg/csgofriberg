import { z } from 'zod';
import { db } from '../../../server/src/db/knex';
import { difficultySchema } from './validation';
import type { Difficulty, LocationReplayPage, LocationStatsResponse, LocationStatsSummary } from './types';
import { acceptedSubmissionCount } from './submissions';
import { cached, invalidateCached } from '../../../server/src/services/queryCache';

export const LOCATION_GLOBAL_STATS_CACHE_KEY = 'location:stats:global:v3:grouped';
export const locationPersonalStatsCacheKey = (owner: string) => `location:stats:personal:v1:${owner}`;

export async function invalidateLocationPersonalStats(...owners: string[]): Promise<void> {
  const unique = [...new Set(owners.filter(Boolean))];
  if (!unique.length) return;
  await invalidateCached(...unique.map(locationPersonalStatsCacheKey));
}

export const locationStatsQuery = z.object({
  difficulties: z.string().default('easy,normal,hard')
    .transform((value) => [...new Set(value.split(','))])
    .pipe(z.array(difficultySchema).min(1).max(3)),
});
export const locationReplaysQuery = locationStatsQuery.extend({
  type: z.enum(['single', 'multi']).default('single'),
  mode: z.enum(['all', 'random', 'daily']).default('all'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(15),
});

interface LocationBucket {
  difficulty: Difficulty;
  mode: string;
  entries: number;
  games: number;
  scoreSum: number;
  best: number;
  wins: number;
}

interface GroupedLocationStats {
  buckets: LocationBucket[];
  acceptedSubmissions: number;
}

async function loadGrouped(owner?: string): Promise<GroupedLocationStats> {
  const rank = db.ref('rank');
  const retired = db.ref('retired');
  const query = db('location_results');
  if (owner) query.where({ identity_key: owner });
  // Aggregate from covering indexes instead of scanning payload snapshots per difficulty subset.
  const [rows, acceptedSubmissions] = await Promise.all([
    query.select('difficulty', 'mode').groupBy('difficulty', 'mode')
      .count({ entries: '*' }).countDistinct({ games: 'game_id' })
      .sum({ scoreSum: 'score' }).max({ best: 'score' })
      .sum({ wins: db.raw("case when mode = 'multiplayer' and cast((?) as integer) = 1 and coalesce(cast((?) as text), 'false') not in ('true', '1') then 1 else 0 end", [rank, retired]) }) as unknown as Promise<Array<{
        difficulty: Difficulty; mode: string; entries: number | string; games: number | string;
        scoreSum: number | string; best: number | string; wins: number | string;
      }>>,
    acceptedSubmissionCount(owner),
  ]);
  return {
    acceptedSubmissions,
    buckets: rows.map((row) => ({
      difficulty: row.difficulty,
      mode: row.mode,
      entries: Number(row.entries || 0),
      games: Number(row.games || 0),
      scoreSum: Number(row.scoreSum || 0),
      best: Number(row.best || 0),
      wins: Number(row.wins || 0),
    })),
  };
}

function summarize(grouped: GroupedLocationStats, difficulties: Difficulty[]): LocationStatsSummary {
  const selected = new Set<string>(difficulties);
  let randomGames = 0;
  let dailyGames = 0;
  let singleScoreSum = 0;
  let singleBest = 0;
  let multiGames = 0;
  let multiEntries = 0;
  let multiWins = 0;
  let multiScoreSum = 0;
  for (const bucket of grouped.buckets) {
    if (!selected.has(bucket.difficulty)) continue;
    if (bucket.mode === 'random') {
      randomGames += bucket.entries;
      singleScoreSum += bucket.scoreSum;
      if (bucket.entries > 0) singleBest = Math.max(singleBest, bucket.best);
    } else if (bucket.mode === 'daily') {
      dailyGames += bucket.entries;
      singleScoreSum += bucket.scoreSum;
      if (bucket.entries > 0) singleBest = Math.max(singleBest, bucket.best);
    } else if (bucket.mode === 'multiplayer') {
      multiGames += bucket.games;
      multiEntries += bucket.entries;
      multiWins += bucket.wins;
      multiScoreSum += bucket.scoreSum;
    }
  }
  const singleGames = randomGames + dailyGames;
  return {
    acceptedSubmissions: grouped.acceptedSubmissions,
    singleGames,
    randomGames,
    dailyGames,
    averageScore: singleGames ? Math.round(singleScoreSum / singleGames) : null,
    bestScore: singleGames ? singleBest : null,
    multiGames,
    multiEntries,
    multiWins,
    multiAverageScore: multiEntries ? Math.round(multiScoreSum / multiEntries) : null,
  };
}

export async function locationStatistics(owner: string, difficulties: Difficulty[]): Promise<LocationStatsResponse> {
  // Global totals are grouped once across all difficulties and refreshed in the background via SWR.
  // Personal stats are grouped per owner and invalidated on settlement, claim, or accepted submission.
  const [personalGrouped, globalGrouped] = await Promise.all([
    cached(locationPersonalStatsCacheKey(owner), 60, () => loadGrouped(owner)),
    cached(LOCATION_GLOBAL_STATS_CACHE_KEY, 60, () => loadGrouped(), { localTtlMs: 10_000, staleSeconds: 300 }),
  ]);
  return {
    difficulties,
    personal: summarize(personalGrouped, difficulties),
    global: summarize(globalGrouped, difficulties),
  };
}

export async function locationReplays(owner: string, query: z.infer<typeof locationReplaysQuery>): Promise<LocationReplayPage> {
  const request = db('location_results').where({ identity_key: owner }).whereIn('difficulty', query.difficulties);
  if (query.type === 'multi') request.where({ mode: 'multiplayer' });
  else if (query.mode === 'all') request.whereIn('mode', ['random', 'daily']);
  else request.where({ mode: query.mode });
  const rows = await request.orderBy('finished_at', 'desc').orderBy('game_id', 'desc')
    .limit(query.pageSize + 1).offset((query.page - 1) * query.pageSize)
    .select('game_id', 'mode', 'difficulty', 'score', 'finished_at', 'rank', 'retired');
  return {
    page: query.page, pageSize: query.pageSize, hasNext: rows.length > query.pageSize,
    items: rows.slice(0, query.pageSize).map((row) => {
      return { gameId: row.game_id, mode: row.mode, difficulty: row.difficulty,
        totalScore: Number(row.score), finishedAt: Number(row.finished_at),
        rank: row.rank == null ? null : Number(row.rank), retired: [true, 1, 'true', '1'].includes(row.retired) };
    }),
  };
}
