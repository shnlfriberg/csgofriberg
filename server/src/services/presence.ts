import { evalCommandScript, redis, redisKey } from '../redis';
import { db } from '../db/knex';
import { cached } from './queryCache';
import { ensureLocationPresenceIndex, locationPresenceKey } from './locationPresence';
import { singlePresenceCategories } from './singleGamePresence';
import { dailyCounts, dailySocketsKey } from './dailyPresence';
import { countActiveGridPractice, GRID_PRACTICE_PRESENCE_KEY } from '../grid/practiceStore';
import { countActiveTimelinePractice, TIMELINE_PRACTICE_PRESENCE_KEY } from '../timeline-sort/practiceStore';
import { countActiveTimelineFriend, TIMELINE_FRIEND_PRESENCE_KEY } from '../timeline-sort/roomStore';
import {
  CHAIN_ROOMS_PRESENCE_KEY,
  CHAIN_SOLO_PRESENCE_KEY,
  countActiveChainRooms,
  countActiveChainSolo,
} from '../cs-chain/activeStore';

export const ONLINE_STALE_MS = 150_000;

export interface PresenceStats {
  onlineUsers: number;
  multiplayerRooms: number;
  singleGames: number;
  modes: PresenceModes;
  updatedAt: number;
}

export interface PresenceModes {
  classicSingle: number;
  classicDaily: number;
  turtleSoup: number;
  classicRooms: number;
  relayRooms: number;
  relay2v2Rooms: number;
  locationDaily: number;
  locationRandom: number;
  locationRooms: number;
  timelinePractice:number; timelineDaily:number; timelineFriend:number;
  gridPractice: number; gridDaily: number;
  chainSolo:number; chainRooms:number;
  cardSingle: number;
  cardDaily: number;
  cardFriend: number;
  cardRanked: number;
}

export async function cleanupPresence(): Promise<number[]> {
  const client = redis();
  if (!client) throw new Error('REDIS_UNAVAILABLE');
  const now = Date.now();
  return await evalCommandScript(
    'presence-stats-v5',
    `redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
     redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[2])
     redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', ARGV[2])
     redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', ARGV[2])
     redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', ARGV[2])
     redis.call('ZREMRANGEBYSCORE', KEYS[6], '-inf', ARGV[2])
     redis.call('ZREMRANGEBYSCORE', KEYS[7], '-inf', ARGV[2])
     redis.call('ZREMRANGEBYSCORE', KEYS[8], '-inf', ARGV[2])
     redis.call('ZREMRANGEBYSCORE', KEYS[9], '-inf', ARGV[2])
     redis.call('ZREMRANGEBYSCORE', KEYS[10], '-inf', ARGV[2])
     redis.call('ZREMRANGEBYSCORE', KEYS[11], '-inf', ARGV[2])
     return {
       redis.call('ZCARD', KEYS[1]),
       redis.call('ZCARD', KEYS[2]),
       redis.call('ZCARD', KEYS[3])
     }`,
    [
      redisKey('presence:online'),
      redisKey('presence:rooms'),
      redisKey('presence:single'),
      locationPresenceKey('daily'),
      locationPresenceKey('random'),
      dailySocketsKey(),
      GRID_PRACTICE_PRESENCE_KEY(),
      TIMELINE_PRACTICE_PRESENCE_KEY(),
      TIMELINE_FRIEND_PRESENCE_KEY(),
      CHAIN_SOLO_PRESENCE_KEY(),
      CHAIN_ROOMS_PRESENCE_KEY(),
    ],
    [String(now - ONLINE_STALE_MS), String(now)]
  ) as number[];
}

async function readModes(): Promise<PresenceModes> {
  const client = redis();
  if (!client) throw new Error('REDIS_UNAVAILABLE');
  await ensureLocationPresenceIndex();
  const now = Date.now();
  const counts: PresenceModes = {
    classicSingle: 0, classicDaily: 0, turtleSoup: 0,
    classicRooms: 0, relayRooms: 0, relay2v2Rooms: 0,
    locationDaily: 0, locationRandom: 0, locationRooms: 0,
    timelinePractice:0,timelineDaily:0,timelineFriend:0,
    gridPractice: 0, gridDaily: 0, chainSolo:0, chainRooms:0,
    cardSingle: 0, cardDaily: 0, cardFriend: 0, cardRanked: 0,
  };
  const [
    singles,
    rooms,
    locationRooms,
    cards,
    timeline,
    timelineRedis,
    timelineRooms,
    timelineRoomsRedis,
    grids,
    gridsRedis,
    chainSolo,
    chainSoloRedis,
    chainRooms,
    chainRoomsRedis,
    daily,
  ] = await Promise.all([
    client.zRangeByScore(redisKey('presence:single'), now + 1, '+inf'),
    client.zRangeByScore(redisKey('presence:rooms'), now + 1, '+inf'),
    client.zRange(redisKey('location:rooms'), 0, -1),
    db('card_matches').whereNot('scene', 'daily').whereIn('status', ['waiting', 'preparing', 'playing', 'roundOver'])
      .select('scene').count<Array<{ scene: string; count: number | string }>>({ count: '*' }).groupBy('scene'),
    db('timeline_games').where({status:'playing', scene:'practice'}).where('expires_at', '>', now).count({n:'id'}).first(),
    countActiveTimelinePractice(now),
    db('timeline_rooms').whereIn('status',['waiting','playing']).count({n:'id'}).first(),
    countActiveTimelineFriend(now),
    db('grid_games').where({ finished: false, mode: 'practice' }).whereNotNull('slot')
      .where('expires_at', '>', now).count({ n: 'id' }).first(),
    countActiveGridPractice(now),
    db('chain_games').where({scene:'solo',finished:false}).where('deadline','>',now).count({n:'id'}).first(),
    countActiveChainSolo(now),
    db('chain_rooms').whereIn('status',['waiting','confirm','playing']).count({n:'id'}).first(),
    countActiveChainRooms(now),
    dailyCounts(now),
  ]);
  counts.chainSolo = Number(chainSolo?.n ?? 0) + chainSoloRedis;
  counts.chainRooms = Number(chainRooms?.n ?? 0) + chainRoomsRedis;
  counts.gridPractice = Number(grids?.n ?? 0) + gridsRedis;
  counts.timelinePractice = Number(timeline?.n ?? 0) + timelineRedis;
  counts.timelineFriend = Number(timelineRooms?.n ?? 0) + timelineRoomsRedis;
  // Bounded batches over active indexes only. Never load historical matches or a
  // full card payload just to count it; share this snapshot across admins/instances.
  for (let offset = 0; offset < singles.length; offset += 100) {
    const categories = await singlePresenceCategories(singles.slice(offset, offset + 100));
    for (const category of categories)
      if (category === 'turtleSoup' || category === 'classicSingle') counts[category]++;
  }
  for (let offset = 0; offset < rooms.length; offset += 100) {
    const ids = rooms.slice(offset, offset + 100);
    const batch = client.multi();
    for (const id of ids) batch.hmGet(redisKey(`room:${id}:meta`), ['status', 'gameMode']);
    const rawMetadata = await batch.exec() as unknown as Array<(string | null)[]>;
    const missingIndices: number[] = [];
    const resolved: Array<[string | null | undefined, string | null | undefined]> = rawMetadata.map((entry, index) => {
      const [status, mode] = Array.isArray(entry) ? entry : [null, null];
      if (!status) missingIndices.push(index);
      return [status, mode];
    });
    if (missingIndices.length) {
      const legacyRaw = await client.mGet(missingIndices.map((index) => redisKey(`room:${ids[index]}`)));
      for (let j = 0; j < missingIndices.length; j++) {
        const raw = legacyRaw[j];
        if (!raw) continue;
        try {
          const room = JSON.parse(raw);
          resolved[missingIndices[j]] = [room?.status, room?.gameMode];
        } catch { continue; } // A corrupt legacy room must not blank all counters.
      }
    }
    for (const [status, mode] of resolved) {
      if (!status || !['waiting', 'starting', 'playing', 'round_over'].includes(status)) continue;
      counts[mode === 'relay' ? 'relayRooms' : mode === 'relay2v2' ? 'relay2v2Rooms' : 'classicRooms']++;
    }
  }
  for (let offset = 0; offset < locationRooms.length; offset += 100) {
    // These scores are maintenance times, NOT expiry times.
    const keys = locationRooms.slice(offset, offset + 100).map(id => redisKey(`location:room:${id}`));
    if (keys.length) counts.locationRooms += await client.exists(keys);
  }
  counts.locationRandom = await client.zCount(locationPresenceKey('random'), now + 1, '+inf');
  const scenes = { practice: 'cardSingle', friend: 'cardFriend', ranked: 'cardRanked' } as const;
  for (const row of cards) {
    const key = scenes[row.scene as keyof typeof scenes];
    if (key) counts[key] = Number(row.count);
  }
  return { ...counts, ...daily };
}

interface PresenceSnapshot {
  onlineUsers: number;
  multiplayerRooms: number;
  modes: PresenceModes;
}

async function readPresenceSnapshot(): Promise<PresenceSnapshot> {
  const [result, modes] = await Promise.all([cleanupPresence(), readModes()]);
  return {
    onlineUsers: Number(result[0] ?? 0),
    multiplayerRooms: Number(result[1] ?? 0),
    modes,
  };
}

export async function getPresenceStats(): Promise<PresenceStats> {
  const snapshot = await cached<PresenceSnapshot | PresenceModes>(
    'presence:modes:v2',
    5,
    readPresenceSnapshot,
    { localTtlMs: 3_000, staleSeconds: 15 }
  );
  let onlineUsers: number;
  let multiplayerRooms: number;
  let modes: PresenceModes;
  if ('modes' in snapshot) {
    onlineUsers = snapshot.onlineUsers;
    multiplayerRooms = snapshot.multiplayerRooms;
    modes = snapshot.modes;
  } else {
    const result = await cleanupPresence();
    onlineUsers = Number(result[0] ?? 0);
    multiplayerRooms = Number(result[1] ?? 0);
    modes = snapshot;
  }
  return {
    onlineUsers,
    // Retain the legacy fields for older clients.
    multiplayerRooms,
    singleGames: modes.classicSingle + modes.turtleSoup + modes.classicDaily,
    modes,
    updatedAt: Date.now(),
  };
}
