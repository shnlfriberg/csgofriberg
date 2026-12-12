import { db } from '../db/knex';
import { cached } from '../services/queryCache';
import { dayAt, type Difficulty } from './rules';

export type GridLevel = Difficulty | 'all';
type Mode = 'practice' | 'daily';
type ModeTotal = { mode: Mode; played: number | string; points: number | string; best: number; perfect: number | string };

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

async function aggregate(owner: string | null, level: GridLevel, mode?: Mode) {
  const rows = await completed(owner, level, mode).groupBy('mode').select('mode')
    .count({ played: 'id' }).sum({ points: 'score' }).max({ best: 'score' })
    .sum<ModeTotal[]>({ perfect: db.raw('case when score = 9 then 1 else 0 end') });
  let played = 0, points = 0, best = 0, perfect = 0;
  const totals = rows.map(row => {
    const count = Number(row.played), sum = Number(row.points), high = Number(row.best);
    played += count;
    points += sum;
    best = Math.max(high, best);
    perfect += Number(row.perfect);
    return { mode: row.mode, played: count, average: sum / count, best: high };
  });
  return { played, average: played ? points / played : 0, best, perfect, totals };
}

export async function career(owner: string, level: GridLevel = 'all', mode?: Mode) {
  const { totals, ...personal } = await aggregate(owner, level, mode);
  return { personal, totals };
}

export async function summary(owner: string, level: GridLevel = 'normal', mode?: Mode) {
  const [stats, daily] = await Promise.all([
    career(owner, level, mode),
    mode === 'practice' ? [] : completed(owner, level, 'daily').groupBy('day').orderBy('day').select('day')
      .max<Array<{ day: string; score: number }>>({ score: 'score' }),
  ]);
  let streak = 0, best = 0, last = '';
  for (const row of daily) {
    const adjacent = Date.parse(row.day) - Date.parse(last) === 86400000;
    streak = Number(row.score) === 9 ? (adjacent ? streak + 1 : 1) : 0;
    best = Math.max(best, streak);
    last = row.day;
  }
  if (last < dayAt(Date.now() - 86400000)) streak = 0;
  return { ...stats, days: daily.length, streak, best };
}

export async function statistics(owner: string, level: GridLevel = 'normal', mode?: Mode) {
  // Unfinished daily boards become final at Beijing midnight, even without a write.
  const key = `grid:stats:v1:${dayAt()}:${level}:${mode ?? 'all'}`;
  const [personal, global] = await Promise.all([
    summary(owner, level, mode),
    cached(key, 60, () => aggregate(null, level, mode)),
  ]);
  return { ...personal, global };
}

export async function replayPage(owner: string, level: GridLevel, mode: Mode | undefined, page: number, size = 20) {
  const rows = await completed(owner, level, mode)
    .orderBy('created_at', 'desc').orderBy('id').limit(size + 1).offset((page - 1) * size)
    .select('id', 'mode', 'difficulty', 'day', 'score', 'created_at');
  return { items: rows.slice(0, size), hasNext: rows.length > size };
}
