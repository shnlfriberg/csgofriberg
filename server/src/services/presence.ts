import type { PresenceModes, PresenceStats } from '@friberg/shared-core';
import { evalCommandScript, redis, redisKey } from '../redis';
import { cached } from './queryCache';
import { singlePresenceCategories } from './singleGamePresence';
import { dailyCounts, dailySocketsKey } from './dailyPresence';
import { ONLINE_STALE_MS } from './presenceConstants';
import { GAME_MODULES } from '../games/registry';

export { ONLINE_STALE_MS };
export type { PresenceModes, PresenceStats };

export type ServerPresenceStats = Omit<PresenceStats, 'modes'> & { modes: PresenceModes };

export async function cleanupPresence(): Promise<number[]> {
  const client = redis();
  if (!client) throw new Error('REDIS_UNAVAILABLE');
  const now = Date.now();
  const keys = [
    redisKey('presence:online'),
    redisKey('presence:rooms'),
    redisKey('presence:single'),
    dailySocketsKey(),
    ...GAME_MODULES.flatMap((mod) => mod.presence?.zsetKeys?.() ?? []),
  ];
  return await evalCommandScript(
    'presence-stats-v6',
    `redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
     for i = 2, #KEYS do
       redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', ARGV[2])
     end
     return {
       redis.call('ZCARD', KEYS[1]),
       redis.call('ZCARD', KEYS[2]),
       redis.call('ZCARD', KEYS[3])
     }`,
    keys,
    [String(now - ONLINE_STALE_MS), String(now)],
  ) as number[];
}

async function readModes(): Promise<PresenceModes> {
  const client = redis();
  if (!client) throw new Error('REDIS_UNAVAILABLE');
  const now = Date.now();
  const counts: PresenceModes = {
    classicSingle: 0,
    classicDaily: 0,
    turtleSoup: 0,
    classicRooms: 0,
    relayRooms: 0,
    relay2v2Rooms: 0,
    locationDaily: 0,
    locationRandom: 0,
    locationRooms: 0,
    timelinePractice: 0,
    timelineDaily: 0,
    timelineFriend: 0,
    gridPractice: 0,
    gridDaily: 0,
    chainSolo: 0,
    chainRooms: 0,
    cardSingle: 0,
    cardDaily: 0,
    cardFriend: 0,
    cardRanked: 0,
  };
  const [singles, rooms, modulePartials, daily] = await Promise.all([
    client.zRangeByScore(redisKey('presence:single'), now + 1, '+inf'),
    client.zRangeByScore(redisKey('presence:rooms'), now + 1, '+inf'),
    Promise.all(
      GAME_MODULES.map((mod) =>
        mod.presence?.countModes ? mod.presence.countModes(now) : Promise.resolve<Partial<PresenceModes>>({}),
      ),
    ),
    dailyCounts(now),
  ]);
  for (const partial of modulePartials) {
    Object.assign(counts, partial);
  }
  // Bounded batches over active indexes only. Never load historical matches or a
  // full card payload just to count it; share this snapshot across admins/instances.
  for (let offset = 0; offset < singles.length; offset += 100) {
    const categories = await singlePresenceCategories(singles.slice(offset, offset + 100));
    for (const category of categories) {
      if (category === 'turtleSoup' || category === 'classicSingle') counts[category]++;
    }
  }
  for (let offset = 0; offset < rooms.length; offset += 100) {
    const ids = rooms.slice(offset, offset + 100);
    const batch = client.multi();
    for (const id of ids) batch.hmGet(redisKey(`room:${id}:meta`), ['status', 'gameMode']);
    const rawMetadata = (await batch.exec()) as unknown as Array<(string | null)[]>;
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
        } catch {
          continue; // A corrupt legacy room must not blank all counters.
        }
      }
    }
    for (const [status, mode] of resolved) {
      if (!status || !['waiting', 'starting', 'playing', 'round_over'].includes(status)) continue;
      counts[mode === 'relay' ? 'relayRooms' : mode === 'relay2v2' ? 'relay2v2Rooms' : 'classicRooms']++;
    }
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

export async function getPresenceStats(): Promise<ServerPresenceStats> {
  const snapshot = await cached<PresenceSnapshot | PresenceModes>(
    'presence:modes:v2',
    5,
    readPresenceSnapshot,
    { localTtlMs: 3_000, staleSeconds: 15 },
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
