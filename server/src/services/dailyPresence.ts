import { z } from 'zod';
import { db } from '../db/knex';
import { redis, redisKey } from '../redis';
import { activeGameKey } from '../../../games/location/server/store';
import { DIFFICULTIES } from '../../../games/location/server/rules';
import { DAILY_CHALLENGE_DIFFICULTIES, dailyChallengeMode } from './dailyChallenge';
import { singleActiveKey } from './singleGameStore';
import { ensureLocationPresenceIndex, locationPresenceKey } from '../../../games/location/server/presence';
import { shanghaiDay } from './shanghaiDay';

const board = z.object({
  mode: z.enum(['classicDaily', 'locationDaily', 'timelineDaily', 'gridDaily', 'cardDaily']),
  gameId: z.string().uuid(),
}).strict();
export const dailySignal = board.nullable();
const storedAttempt = board.extend({ owner: z.string().min(1) });
type Signal = z.infer<typeof dailySignal>;
type Attempt = NonNullable<Signal> & { owner: string };
const lifetime = 300;
export const dailySocketsKey = () => redisKey('presence:daily:sockets');
const socketKey = (id: string) => redisKey(`presence:daily:socket:${id}`);

// A socket can advertise one board. Disconnecting one tab must not erase another.
// Keep these short-lived signals independent of the resume, scoring and room keys.
export async function setDailyPresence(socketId: string, owner: string, signal: Signal) {
  const client = redis();
  if (!client) throw new Error('REDIS_UNAVAILABLE');
  const batch = client.multi();
  if (signal) {
    batch.set(socketKey(socketId), JSON.stringify({ mode: signal.mode, gameId: signal.gameId, owner }), { EX: lifetime });
    batch.zAdd(dailySocketsKey(), { score: Date.now() + lifetime * 1000, value: socketId });
  } else {
    batch.del(socketKey(socketId));
    batch.zRem(dailySocketsKey(), socketId);
  }
  await batch.exec();
}

// Match against the identity's small resume pointers and the unfinished-game
// index. Never transfer location snapshots or answers to count viewers.
async function redisAttempts(rows: Attempt[], location: boolean, now: number, day: string) {
  if (!rows.length) return 0;
  if (location) await ensureLocationPresenceIndex();
  const client = redis()!;
  const keys = rows.flatMap(({ owner }) => location
    ? DIFFICULTIES.map(difficulty => redisKey('location:' + activeGameKey({
        owner: { key: owner, userId: null, name: '' }, difficulty, mode: 'daily',
      })))
    : DAILY_CHALLENGE_DIFFICULTIES.map(d => singleActiveKey(owner, dailyChallengeMode(day, d))));
  const [pointers, scores] = await Promise.all([
    client.mGet(keys),
    client.zmScore(location ? locationPresenceKey('daily') : redisKey('presence:single'), rows.map(r => r.gameId)),
  ]);
  const width = keys.length / rows.length;
  return rows.filter(({ gameId }, i) => Number(scores[i]) > now &&
    pointers.slice(i * width, (i + 1) * width).includes(location ? JSON.stringify(gameId) : gameId)).length;
}

export async function dailyCounts(now: number) {
  const client = redis()!;
  const day = shanghaiDay(now);
  const counts = { classicDaily: 0, locationDaily: 0, timelineDaily: 0, gridDaily: 0, cardDaily: 0 };
  const sockets = await client.zRangeByScore(dailySocketsKey(), now + 1, '+inf');
  const attempts = new Map<string, Attempt>();
  for (let i = 0; i < sockets.length; i += 100) {
    const batch = await client.mGet(sockets.slice(i, i + 100).map(socketKey));
    for (const value of batch) {
      if (!value) continue;
      // Deduplicate across tabs and instances, keeping different owners
      // separate until verified. A damaged cache entry cannot block all modes.
      try {
        const parsed = storedAttempt.safeParse(JSON.parse(value));
        if (parsed.success) attempts.set(JSON.stringify(parsed.data), parsed.data);
      } catch { continue; }
    }
  }
  const all = [...attempts.values()];
  for (let i = 0; i < all.length; i += 100) {
    const batch = all.slice(i, i + 100);
    const ofMode = (mode: Attempt['mode']) => batch.filter(r => r.mode === mode);
    const ids = (mode: Attempt['mode']) => ofMode(mode).map(r => r.gameId);
    const timelineIds = ids('timelineDaily'), gridIds = ids('gridDaily'), cardIds = ids('cardDaily');
    const [classic, location, timeline, grid, card] = await Promise.all([
      redisAttempts(ofMode('classicDaily'), false, now, day),
      redisAttempts(ofMode('locationDaily'), true, now, day),
      timelineIds.length ? db('timeline_games').whereIn('id', timelineIds)
        .where({ scene: 'daily', status: 'playing', day }).whereNotNull('slot').select('id', 'owner') : [],
      gridIds.length ? db('grid_games').whereIn('id', gridIds)
        .where({ mode: 'daily', finished: false, day }).whereNotNull('slot').select('id', 'owner') : [],
      // Includes repeat daily hands. Their server deadline is Shanghai midnight.
      cardIds.length ? db('card_matches as m').join('card_seats as s', 'm.id', 's.match_id')
        .whereIn('m.id', cardIds).where({ 'm.scene': 'daily', 'm.status': 'playing' })
        .where('m.due_at', '>', now).select('m.id as id', 's.identity_key as owner') : [],
    ]);
    counts.classicDaily += classic;
    counts.locationDaily += location;
    for (const [mode, rows] of [['timelineDaily', timeline], ['gridDaily', grid], ['cardDaily', card]] as const) {
      counts[mode] += rows.filter(row => batch.some(r =>
        r.mode === mode && r.gameId === row.id && r.owner === row.owner)).length;
    }
  }
  return counts;
}
