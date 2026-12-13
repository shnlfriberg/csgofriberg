import { randomUUID } from 'crypto';
import { redisKey } from '../../redis';
import { config } from '../../config';
import { logTransientError } from '../transientLog';
import {
  MAX_GLOBAL_ROOMS,
  MAX_ROOMS_PER_IP,
  ROOM_TTL_SECONDS,
  evalCachedStateScript,
  stateRedis,
  type StoredRoom,
} from './types';
import { clearIdentityRoom, getRoom, saveRoom } from './repository';

const localLocks = new Map<string, Promise<void>>();

export async function reserveRoomCapacity(ip: string, roomId: string): Promise<boolean> {
  const client = stateRedis();
  if (!client) return true;
  const result = await evalCachedStateScript(
    'room-capacity-reserve-v1',
    `redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
     redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[1])
     if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
     if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[3]) then return 0 end
     redis.call('ZADD', KEYS[1], ARGV[4], ARGV[5])
     redis.call('ZADD', KEYS[2], ARGV[4], ARGV[5])
     redis.call('expire', KEYS[2], ARGV[6])
     return 1`,
    {
      keys: [redisKey('rooms:active'), redisKey(`rooms:active:ip:${ip}`)],
      arguments: [
        String(Date.now() - ROOM_TTL_SECONDS * 1000),
        String(MAX_GLOBAL_ROOMS),
        String(MAX_ROOMS_PER_IP),
        String(Date.now()),
        roomId,
        String(ROOM_TTL_SECONDS),
      ],
    }
  );
  return Number(result) === 1;
}

export async function releaseRoomCapacity(ip: string, roomId: string): Promise<void> {
  const client = stateRedis();
  if (!client) return;
  await Promise.all([
    client.zRem(redisKey('rooms:active'), roomId),
    client.zRem(redisKey(`rooms:active:ip:${ip}`), roomId),
  ]);
}

async function acquireRedisLock(id: string): Promise<(() => Promise<void>) | null> {
  const client = stateRedis();
  if (!client) return null;
  const token = randomUUID();
  const key = redisKey(`lock:room:${id}`);
  const deadline = Date.now() + config.roomLockWaitMs;
  let attempt = 0;
  do {
    if (await client.set(key, token, { NX: true, PX: 15_000 })) {
      return async () => {
        await evalCachedStateScript(
          'room-lock-release-v1',
          'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
          { keys: [key], arguments: [token] }
        );
      };
    }
    const delay = Math.min(50, 8 + attempt * 4) + Math.floor(Math.random() * 8);
    attempt += 1;
    await new Promise((resolve) => setTimeout(resolve, delay));
  } while (Date.now() < deadline);
  throw new Error('ROOM_BUSY');
}

function syncResultRoomVersion<T>(result: T, room: StoredRoom): void {
  if (!result || typeof result !== 'object' || !('room' in result)) return;
  const snapshot = (result as { room?: StoredRoom }).room;
  if (!snapshot) return;
  snapshot.revision = room.revision;
  snapshot.updatedAt = room.updatedAt;
}

export async function withRoomLock<T>(
  id: string,
  handler: (room: StoredRoom) => Promise<T> | T,
  shouldSave: (result: T) => boolean = () => true
): Promise<T | null> {
  const releaseRedis = await acquireRedisLock(id);
  if (releaseRedis) {
    try {
      const room = await getRoom(id);
      if (!room) return null;
      const result = await handler(room);
      if (shouldSave(result)) {
        await saveRoom(room);
        syncResultRoomVersion(result, room);
      }
      return result;
    } finally {
      await releaseRedis().catch((err) => logTransientError('[room:lock-release]', err));
    }
  }

  const previous = localLocks.get(id) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => current);
  localLocks.set(id, queued);
  await previous;
  try {
    const room = await getRoom(id);
    if (!room) return null;
    const result = await handler(room);
    if (shouldSave(result)) {
      await saveRoom(room);
      syncResultRoomVersion(result, room);
    }
    return result;
  } finally {
    release();
    if (localLocks.get(id) === queued) localLocks.delete(id);
  }
}

export async function removeExpiredSpectators(
  roomId: string,
  identities: string[],
  now = Date.now()
): Promise<{ room: StoredRoom; removedKeys: string[] } | null> {
  const candidates = new Set(identities);
  const result = await withRoomLock(roomId, (room) => {
    const removedKeys: string[] = [];
    room.spectators = room.spectators.filter((spectator) => {
      if (
        candidates.has(spectator.key) &&
        !spectator.connected &&
        spectator.disconnectDeadline !== null &&
        spectator.disconnectDeadline <= now
      ) {
        removedKeys.push(spectator.key);
        return false;
      }
      return true;
    });
    return { room, removedKeys };
  }, (value) => value.removedKeys.length > 0);
  if (!result) return null;
  await Promise.all(result.removedKeys.map((identity) => clearIdentityRoom(identity, roomId)));
  return result;
}
