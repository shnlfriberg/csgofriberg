import { db } from '../../../server/src/db/knex';
import { cached, invalidateCached } from '../../../server/src/services/queryCache';
import { dayAt, type Difficulty } from './rules';

export type GridLevel = Difficulty | 'all';
type Mode = 'practice' | 'daily';

export const gridGlobalStatsCacheKey = (today = dayAt()) => `grid:stats:global:v2:${today}`;
export const gridPersonalStatsCacheKey = (owner: string, today = dayAt()) => `grid:stats:personal:v1:${owner}:${today}`;

export async function invalidateGridPersonalStats(...owners: string[]): Promise<void> {
  const unique = [...new Set(owners.filter(Boolean))];
  if (!unique.length) return;
  const today = dayAt();
  await invalidateCached(
    ...unique.flatMap((owner) => [
      gridPersonalStatsCacheKey(owner, today),
      `room-player-performance:${owner}`,
    ]),
  );
}

interface GridBucket {
  difficulty: Difficulty;
  mode: Mode;
  played: number;
  points: number;
  best: number;
  perfect: number;
}

interface DailyScoreRow {
  difficulty: Difficulty;
  day: string;
  score: number;
}

interface GroupedPersonalGrid {
  buckets: GridBucket[];
  dailyScores: DailyScoreRow[];
}

type RawDifficultyAgg = {
  difficulty: Difficulty;
  played: number | string;
  points: number | string;
  best: number | string;
  perfect: number | string;
};

function completed(owner: string | null, level: GridLevel, mode?: Mode) {
  const query = db('grid_games').where(scope => {
    scope.where({ mode: 'practice', finished: true }).orWhere(daily => {
      daily.where({ mode: 'daily' }).whereNotNull('slot')
        .andWhere(end => end.where({ finished: true }).orWhere('day', '<', dayAt()));
    });
  });
  if (owner !== null) query.where({ owner });
  if (level !== 'all') query.where({ difficulty: level });
  if (mode) query.where({ mode });
  return query;
}

async function loadBuckets(owner: string | null, today: string): Promise<GridBucket[]> {
  const selectAgg = (query: ReturnType<typeof db>) =>
    query
      .groupBy('difficulty')
      .select('difficulty')
      .count({ played: '*' })
      .sum({ points: 'score' })
      .max({ best: 'score' })
      .sum<RawDifficultyAgg[]>({ perfect: db.raw('case when score = 9 then 1 else 0 end') });

  // Split practice, past daily, and today's finished daily into index-only scans (no OR full scan).
  const practiceQuery = db('grid_games').where({ mode: 'practice', finished: true });
  const pastDailyQuery = db('grid_games').where({ mode: 'daily' }).whereNotNull('slot').where('day', '<', today);
  const todayDailyQuery = db('grid_games').where({ mode: 'daily', finished: true }).whereNotNull('slot').where('day', '>=', today);
  if (owner !== null) {
    practiceQuery.where({ owner });
    pastDailyQuery.where({ owner });
    todayDailyQuery.where({ owner });
  }
  const [practiceRows, pastDailyRows, todayDailyRows] = await Promise.all([
    selectAgg(practiceQuery),
    selectAgg(pastDailyQuery),
    selectAgg(todayDailyQuery),
  ]);

  const byKey = new Map<string, GridBucket>();
  const merge = (mode: Mode, rows: RawDifficultyAgg[]) => {
    for (const row of rows) {
      const played = Number(row.played);
      if (!played) continue;
      const key = `${row.difficulty}:${mode}`;
      const existing = byKey.get(key);
      const points = Number(row.points);
      const best = Number(row.best);
      const perfect = Number(row.perfect);
      if (existing) {
        existing.played += played;
        existing.points += points;
        existing.best = Math.max(existing.best, best);
        existing.perfect += perfect;
      } else {
        byKey.set(key, { difficulty: row.difficulty, mode, played, points, best, perfect });
      }
    }
  };
  merge('practice', practiceRows);
  merge('daily', pastDailyRows);
  merge('daily', todayDailyRows);
  return [...byKey.values()];
}

async function loadPersonalGrouped(owner: string, today: string): Promise<GroupedPersonalGrid> {
  const [buckets, pastDaily, todayDaily] = await Promise.all([
    loadBuckets(owner, today),
    db('grid_games')
      .where({ owner, mode: 'daily' })
      .whereNotNull('slot')
      .where('day', '<', today)
      .groupBy('difficulty', 'day')
      .select('difficulty', 'day')
      .max<Array<{ difficulty: Difficulty; day: string; score: number | string }>>({ score: 'score' }),
    db('grid_games')
      .where({ owner, mode: 'daily', finished: true })
      .whereNotNull('slot')
      .where('day', '>=', today)
      .groupBy('difficulty', 'day')
      .select('difficulty', 'day')
      .max<Array<{ difficulty: Difficulty; day: string; score: number | string }>>({ score: 'score' }),
  ]);
  const dailyScores = [...pastDaily, ...todayDaily].map((row) => ({
    difficulty: row.difficulty,
    day: row.day,
    score: Number(row.score),
  }));
  return { buckets, dailyScores };
}

function summarizeBuckets(buckets: GridBucket[], level: GridLevel, mode?: Mode) {
  const byMode = new Map<Mode, { played: number; points: number; best: number; perfect: number }>();
  for (const bucket of buckets) {
    if (level !== 'all' && bucket.difficulty !== level) continue;
    if (mode && bucket.mode !== mode) continue;
    const entry = byMode.get(bucket.mode) ?? { played: 0, points: 0, best: 0, perfect: 0 };
    entry.played += bucket.played;
    entry.points += bucket.points;
    entry.best = Math.max(entry.best, bucket.best);
    entry.perfect += bucket.perfect;
    byMode.set(bucket.mode, entry);
  }
  let played = 0, points = 0, best = 0, perfect = 0;
  const totals = [...byMode.entries()].map(([bucketMode, row]) => {
    played += row.played;
    points += row.points;
    best = Math.max(row.best, best);
    perfect += row.perfect;
    return { mode: bucketMode, played: row.played, average: row.points / row.played, best: row.best };
  });
  return { played, average: played ? points / played : 0, best, perfect, totals };
}

function summarizePersonal(grouped: GroupedPersonalGrid, level: GridLevel, mode?: Mode) {
  const { totals, ...personal } = summarizeBuckets(grouped.buckets, level, mode);
  if (mode === 'practice') {
    return { personal, totals, days: 0, streak: 0, best: 0 };
  }
  const bestByDay = new Map<string, number>();
  for (const row of grouped.dailyScores) {
    if (level !== 'all' && row.difficulty !== level) continue;
    const prev = bestByDay.get(row.day);
    bestByDay.set(row.day, prev === undefined ? row.score : Math.max(prev, row.score));
  }
  const daily = [...bestByDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([day, score]) => ({ day, score }));
  let streak = 0, best = 0, last = '';
  for (const row of daily) {
    const adjacent = Date.parse(row.day) - Date.parse(last) === 86400000;
    streak = Number(row.score) === 9 ? (adjacent ? streak + 1 : 1) : 0;
    best = Math.max(best, streak);
    last = row.day;
  }
  if (last < dayAt(Date.now() - 86400000)) streak = 0;
  return { personal, totals, days: daily.length, streak, best };
}

async function getPersonalGrouped(owner: string, today = dayAt()): Promise<GroupedPersonalGrid> {
  return cached(gridPersonalStatsCacheKey(owner, today), 60, () => loadPersonalGrouped(owner, today));
}

export async function career(owner: string, level: GridLevel = 'all', mode?: Mode) {
  const grouped = await getPersonalGrouped(owner);
  const { totals, ...personal } = summarizeBuckets(grouped.buckets, level, mode);
  return { personal, totals };
}

export async function summary(owner: string, level: GridLevel = 'normal', mode?: Mode) {
  const grouped = await getPersonalGrouped(owner);
  return summarizePersonal(grouped, level, mode);
}

export async function statistics(owner: string, level: GridLevel = 'normal', mode?: Mode) {
  // Unfinished daily boards become final at Beijing midnight, even without a write.
  const today = dayAt();
  const [personalGrouped, globalBuckets] = await Promise.all([
    getPersonalGrouped(owner, today),
    cached(gridGlobalStatsCacheKey(today), 120, () => loadBuckets(null, today), {
      localTtlMs: 15_000,
      staleSeconds: 600,
    }),
  ]);
  return {
    ...summarizePersonal(personalGrouped, level, mode),
    global: summarizeBuckets(globalBuckets, level, mode),
  };
}

export async function replayPage(owner: string, level: GridLevel, mode: Mode | undefined, page: number, size = 20) {
  const rows = await completed(owner, level, mode)
    .orderBy('created_at', 'desc').orderBy('id').limit(size + 1).offset((page - 1) * size)
    .select('id', 'mode', 'difficulty', 'day', 'score', 'created_at');
  return { items: rows.slice(0, size), hasNext: rows.length > size };
}
