import { db } from '../db/knex';
import { cached } from '../services/queryCache';
import type { Scene } from './games';
function records(owner: string | null, scene?: Scene) {
  const q = db('chain_seats as s')
    .join('chain_games as g', 'g.id', 's.game_id')
    .where({ 'g.finished': true });
  if (owner !== null) q.where('s.career_owner', owner);
  return scene ? q.where('g.scene', scene) : q;
}
async function aggregate(owner: string | null, scene?: Scene) {
  const outcomeCount = (value: string) => db.raw('case when s.outcome = ? then 1 else 0 end', [value]);
  const rows = await records(owner, scene)
    .groupBy('g.scene')
    .select('g.scene')
    .countDistinct({ games: 'g.id' })
    .count({ n: 'g.id' })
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
  const blank = () => ({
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
  });
  const result = { solo: blank(), friend: blank(), match: blank() };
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
    s.average = s.total / s.played;
    s.winRate = s.win / s.played;
  }
  return result;
}
export function career(owner: string, scene?: Scene) {
  return aggregate(owner, scene);
}
export async function statistics(owner: string, scene?: Scene) {
  const [personal, global] = await Promise.all([
    career(owner, scene),
    cached(`chain:stats:v1:${scene ?? 'all'}`, 60, () => aggregate(null, scene)),
  ]);
  return { ...personal, global };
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
    const count = async (q: ReturnType<typeof db>) => Number((await q.count({ n: '*' }).first())?.n ?? 0);
    const [solo, queue, waiting, playing, overdue] = await Promise.all([
      count(db('chain_games').where({ scene: 'solo', finished: false })),
      count(db('chain_queue').where('expires_at', '>', Date.now())),
      count(db('chain_rooms').whereIn('status', ['waiting', 'confirm'])),
      count(db('chain_rooms').where({ status: 'playing' })),
      count(db('chain_games').where({ finished: false }).where('deadline', '<=', Date.now())),
    ]);
    return { solo, queue, waiting, playing, overdue };
  });
}
