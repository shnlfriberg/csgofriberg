import { db } from '../db/knex';
import type { Scene } from './games';
function records(owner: string, scene?: Scene) {
  const q = db('chain_seats as s')
    .join('chain_games as g', 'g.id', 's.game_id')
    .where({ 's.career_owner': owner, 'g.finished': true });
  return scene ? q.where('g.scene', scene) : q;
}
export async function career(owner: string, scene?: Scene) {
  const rows = await records(owner, scene)
    .groupBy('g.scene', 's.outcome')
    .select('g.scene', 's.outcome')
    .count({ n: 'g.id' })
    .sum({ total: 's.score' })
    .max<
      Array<{
        scene: Scene;
        outcome: string;
        n: string | number;
        total: string | number;
        best: string | number;
      }>
    >({ best: 's.score' });
  const blank = () => ({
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
    const s = result[row.scene as Scene],
      n = Number(row.n);
    s.played += n;
    s.total += Number(row.total);
    s.best = Math.max(s.best, Number(row.best));
    if (['win', 'loss', 'draw', 'full'].includes(row.outcome))
      s[row.outcome as 'win' | 'loss' | 'draw' | 'full'] += n;
    s.average = s.total / s.played;
    s.winRate = s.win / s.played;
  }
  return result;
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
  const count = async (q: ReturnType<typeof db>) => Number((await q.count({ n: '*' }).first())?.n ?? 0);
  const [solo, queue, waiting, playing, overdue] = await Promise.all([
    count(db('chain_games').where({ scene: 'solo', finished: false })),
    count(db('chain_queue').where('expires_at', '>', Date.now())),
    count(db('chain_rooms').whereIn('status', ['waiting', 'confirm'])),
    count(db('chain_rooms').where({ status: 'playing' })),
    count(db('chain_games').where({ finished: false }).where('deadline', '<=', Date.now())),
  ]);
  return { solo, queue, waiting, playing, overdue };
}
