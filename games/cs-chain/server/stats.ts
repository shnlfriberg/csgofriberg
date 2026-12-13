import { db } from '../../../server/src/db/knex';
import { cached, invalidateCached } from '../../../server/src/services/queryCache';
import { countActiveChainGameStats, countActiveChainRoomStats, countActiveQueue } from './activeStore';
import type { Scene } from './games';

export const CHAIN_GLOBAL_STATS_CACHE_KEY = 'chain:stats:global:v2:grouped';
export const chainPersonalStatsCacheKey = (owner: string) => `chain:stats:personal:v1:${owner}`;

export async function invalidateChainPersonalStats(...owners: string[]): Promise<void> {
  const unique = [...new Set(owners.filter(Boolean))];
  if (!unique.length) return;
  await invalidateCached(
    ...unique.flatMap((owner) => [
      chainPersonalStatsCacheKey(owner),
      `room-player-performance:${owner}`,
    ]),
  );
}

type SceneSummary = {
  games: number;
  played: number;
  total: number;
  best: number;
  average: number;
  full: number;
  win: number;
  loss: number;
  draw: number;
  winRate: number;
};

type ChainSummary = Record<Scene, SceneSummary>;

function blank(): SceneSummary {
  return {
    games: 0,
    played: 0,
    total: 0,
    best: 0,
    average: 0,
    full: 0,
    win: 0,
    loss: 0,
    draw: 0,
    winRate: 0,
  };
}

function emptySummary(): ChainSummary {
  return { solo: blank(), friend: blank(), match: blank() };
}

function sliceScene(summary: ChainSummary, scene?: Scene): ChainSummary {
  if (!scene) return summary;
  const result = emptySummary();
  result[scene] = summary[scene];
  return result;
}

function records(owner: string | null, scene?: Scene) {
  const q = db('chain_seats as s')
    .join('chain_games as g', 'g.id', 's.game_id')
    .where({ 'g.finished': true });
  if (owner !== null) q.where('s.career_owner', owner);
  return scene ? q.where('g.scene', scene) : q;
}

async function aggregateGlobal(): Promise<ChainSummary> {
  const outcomeCount = (value: string) => db.raw('case when s.outcome = ? then 1 else 0 end', [value]);
  // Split distinct game counts from seat totals so both queries stay index-only without COUNT(DISTINCT).
  const [gameRows, seatRows] = await Promise.all([
    db('chain_games')
      .where({ finished: true })
      .groupBy('scene')
      .select('scene')
      .count<{ scene: Scene; games: string | number }[]>({ games: '*' }),
    db('chain_games as g')
      .join('chain_seats as s', 's.game_id', 'g.id')
      .where({ 'g.finished': true })
      .groupBy('g.scene')
      .select('g.scene')
      .count({ n: '*' })
      .sum({
        total: 's.score', win: outcomeCount('win'), loss: outcomeCount('loss'),
        draw: outcomeCount('draw'), full: outcomeCount('full'),
      })
      .max<
        Array<{
          scene: Scene;
          win: string | number;
          loss: string | number;
          draw: string | number;
          full: string | number;
          n: string | number;
          total: string | number;
          best: string | number;
        }>
      >({ best: 's.score' }),
  ]);
  const result = emptySummary();
  for (const row of gameRows) {
    result[row.scene].games = Number(row.games);
  }
  for (const row of seatRows) {
    const s = result[row.scene];
    s.played = Number(row.n);
    s.total = Number(row.total);
    s.best = Number(row.best);
    s.win = Number(row.win);
    s.loss = Number(row.loss);
    s.draw = Number(row.draw);
    s.full = Number(row.full);
    s.average = s.played ? s.total / s.played : 0;
    s.winRate = s.played ? s.win / s.played : 0;
  }
  return result;
}

async function aggregatePersonal(owner: string): Promise<ChainSummary> {
  const outcomeCount = (value: string) => db.raw('case when s.outcome = ? then 1 else 0 end', [value]);
  const rows = await records(owner)
    .groupBy('g.scene')
    .select('g.scene')
    .countDistinct({ games: 'g.id' })
    .count({ n: '*' })
    .sum({
      total: 's.score', win: outcomeCount('win'), loss: outcomeCount('loss'),
      draw: outcomeCount('draw'), full: outcomeCount('full'),
    })
    .max<
      Array<{
        scene: Scene;
        games: string | number;
        win: string | number;
        loss: string | number;
        draw: string | number;
        full: string | number;
        n: string | number;
        total: string | number;
        best: string | number;
      }>
    >({ best: 's.score' });
  const result = emptySummary();
  for (const row of rows) {
    const s = result[row.scene];
    s.games = Number(row.games);
    s.played = Number(row.n);
    s.total = Number(row.total);
    s.best = Number(row.best);
    s.win = Number(row.win);
    s.loss = Number(row.loss);
    s.draw = Number(row.draw);
    s.full = Number(row.full);
    s.average = s.played ? s.total / s.played : 0;
    s.winRate = s.played ? s.win / s.played : 0;
  }
  return result;
}

export async function career(owner: string, scene?: Scene) {
  const grouped = await cached(chainPersonalStatsCacheKey(owner), 60, () => aggregatePersonal(owner));
  return sliceScene(grouped, scene);
}

export async function statistics(owner: string, scene?: Scene) {
  const [personal, globalGrouped] = await Promise.all([
    career(owner, scene),
    cached(CHAIN_GLOBAL_STATS_CACHE_KEY, 120, aggregateGlobal, { localTtlMs: 15_000, staleSeconds: 600 }),
  ]);
  return { ...personal, global: sliceScene(globalGrouped, scene) };
}
export async function history(owner: string, scene: Scene | undefined, page: number, size = 20) {
  const rows = await records(owner, scene)
    .orderBy('g.created_at', 'desc')
    .orderBy('g.id', 'desc')
    .offset((page - 1) * size)
    .limit(size + 1)
    .select('g.id', 'g.topic', 'g.scene', 's.score', 's.outcome', 'g.created_at');
  return {
    type: 'cs-chain',
    items: rows.slice(0, size).map((r) => ({ ...r, type: 'cs-chain', created_at: Number(r.created_at) })),
    page,
    pageSize: size,
    hasNext: rows.length > size,
  };
}
export async function operations() {
  return cached('chain:operations:v1', 15, async () => {
    const now = Date.now();
    const count = async (q: ReturnType<typeof db>) => Number((await q.count({ n: '*' }).first())?.n ?? 0);
    const [
      activeGames,
      activeRooms,
      activeQueue,
      sqlSolo,
      sqlQueue,
      sqlWaiting,
      sqlPlaying,
      sqlOverdue,
    ] = await Promise.all([
      countActiveChainGameStats(now),
      countActiveChainRoomStats(now),
      countActiveQueue(now),
      count(db('chain_games').where({ scene: 'solo', finished: false })),
      count(db('chain_queue').where('expires_at', '>', now)),
      count(db('chain_rooms').whereIn('status', ['waiting', 'confirm'])),
      count(db('chain_rooms').where({ status: 'playing' })),
      count(db('chain_games').where({ finished: false }).where('deadline', '<=', now)),
    ]);
    return {
      solo: activeGames.solo + sqlSolo,
      queue: activeQueue + sqlQueue,
      waiting: activeRooms.waiting + sqlWaiting,
      playing: activeRooms.playing + sqlPlaying,
      overdue: activeGames.overdue + sqlOverdue,
    };
  });
}
