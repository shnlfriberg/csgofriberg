import { config } from '../config';
import { evalCommandScript, redis, redisKey } from '../redis';
import type { Owner } from './games';
import type { Deck, HandSize, Mode } from './rules';
import type { Series } from './series';

export type TimelineRoomPhase = 'waiting' | 'playing' | 'finished' | 'closed';

export interface TimelineSeat extends Owner {
  gameId: string | null;
  vote: boolean;
  left: boolean;
  ready: boolean;
  draft?: { revision: number; order: string[] };
}

export interface TimelineFriendAnswer {
  score: number;
  pairs: number;
  totalPairs: number;
  mistake: { first: string; second: string; days: number } | null;
  order: string[];
  correct: string[];
  requestId: string;
  autoSubmitted?: boolean;
}

export interface ActiveFriendGame {
  id: string;
  owner: string;
  userId: number | null;
  displayName: string;
  mode: Mode;
  size: HandSize;
  deck: Deck;
  status: 'playing' | 'sealed' | 'finished' | 'abandoned' | 'cancelled';
  answer: TimelineFriendAnswer | null;
  score: number | null;
  pairs: number | null;
  seriesResult: string | null;
  createdAt: number;
  finishedAt: number | null;
}

export interface TimelineRoomRecord {
  id: string;
  code: string;
  mode: Mode;
  hand?: HandSize;
  series?: Series;
  phase: TimelineRoomPhase;
  round: string;
  revision: number;
  deadline: number;
  seats: TimelineSeat[];
  games?: Record<string, ActiveFriendGame>;
}

export const TIMELINE_FRIEND_PRESENCE_KEY = () => redisKey('presence:timeline:friend');

const FALLBACK_MAX_ENTRIES = 10_000;
const fallbackRooms = new Map<
  string,
  { value: string; expiresAt: number; deadline: number; phase: TimelineRoomPhase; code: string }
>();
const fallbackCodes = new Map<string, { roomId: string; expiresAt: number }>();
const fallbackDrafts = new Map<string, { value: string; expiresAt: number }>();

function stateClient() {
  const client = redis();
  if (!client && config.redisRequired) throw new Error('REDIS_UNAVAILABLE');
  return client;
}

function roomKey(id: string): string {
  return redisKey(`timeline:room:${id}`);
}

function codeKey(code: string): string {
  return redisKey(`timeline:room:code:${code}`);
}

function dueKey(): string {
  return redisKey('timeline:rooms:due');
}

function draftKey(roomId: string, gameId: string): string {
  return redisKey(`timeline:draft:${roomId}:${gameId}`);
}

function setBounded<T extends { expiresAt: number }>(
  store: Map<string, T>,
  key: string,
  entry: T,
  now: number,
): void {
  store.delete(key);
  if (store.size >= FALLBACK_MAX_ENTRIES) {
    for (const [id, item] of store) {
      if (item.expiresAt <= now) store.delete(id);
    }
    while (store.size >= FALLBACK_MAX_ENTRIES) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  }
  store.set(key, entry);
}

export async function reserveTimelineRoomCode(
  code: string,
  roomId: string,
  ttlSeconds: number,
): Promise<boolean> {
  const ttl = Math.max(60, Math.ceil(ttlSeconds));
  const client = stateClient();
  if (client) {
    const res = await client.set(codeKey(code), roomId, { NX: true, EX: ttl });
    return res === 'OK';
  }
  const now = Date.now();
  const existing = fallbackCodes.get(code);
  if (existing && existing.expiresAt > now) return false;
  setBounded(fallbackCodes, code, { roomId, expiresAt: now + ttl * 1000 }, now);
  return true;
}

export async function releaseTimelineRoomCode(code: string, roomId: string): Promise<void> {
  const client = stateClient();
  if (client) {
    await evalCommandScript(
      'timeline-room-code-release-v1',
      `if redis.call('GET', KEYS[1]) == ARGV[1] then
         return redis.call('DEL', KEYS[1])
       end
       return 0`,
      [codeKey(code)],
      [roomId],
    );
    return;
  }
  if (fallbackCodes.get(code)?.roomId === roomId) {
    fallbackCodes.delete(code);
  }
}

export async function findTimelineRoomIdByCode(code: string): Promise<string | null> {
  const client = stateClient();
  if (client) {
    return await client.get(codeKey(code));
  }
  const item = fallbackCodes.get(code);
  if (!item || item.expiresAt <= Date.now()) {
    fallbackCodes.delete(code);
    return null;
  }
  return item.roomId;
}

export async function readTimelineRoom(id: string): Promise<TimelineRoomRecord | null> {
  const client = stateClient();
  if (client) {
    const raw = await client.get(roomKey(id));
    return raw ? (JSON.parse(raw) as TimelineRoomRecord) : null;
  }
  const item = fallbackRooms.get(id);
  if (!item || item.expiresAt <= Date.now()) {
    fallbackRooms.delete(id);
    return null;
  }
  return JSON.parse(item.value) as TimelineRoomRecord;
}

export async function saveTimelineRoom(room: TimelineRoomRecord): Promise<void> {
  if (room.phase === 'closed') {
    await deleteTimelineRoom(room.id, room.code);
    return;
  }
  const now = Date.now();
  const ttl = Math.max(300, Math.ceil((room.deadline - now) / 1000) + 300);
  const raw = JSON.stringify(room);
  const isActivePresence = room.phase === 'waiting' || room.phase === 'playing';
  const client = stateClient();
  if (client) {
    const batch = client
      .multi()
      .set(roomKey(room.id), raw, { EX: ttl })
      .set(codeKey(room.code), room.id, { EX: ttl })
      .zAdd(dueKey(), { score: room.deadline, value: room.id });
    if (isActivePresence) {
      batch.zAdd(TIMELINE_FRIEND_PRESENCE_KEY(), { score: room.deadline, value: room.id });
    } else {
      batch.zRem(TIMELINE_FRIEND_PRESENCE_KEY(), room.id);
    }
    await batch.exec();
    return;
  }
  const fallbackExpiresAt = Math.max(room.deadline, now) + ttl * 1000;
  setBounded(
    fallbackRooms,
    room.id,
    { value: raw, expiresAt: fallbackExpiresAt, deadline: room.deadline, phase: room.phase, code: room.code },
    now,
  );
  setBounded(fallbackCodes, room.code, { roomId: room.id, expiresAt: fallbackExpiresAt }, now);
}

export async function deleteTimelineRoom(id: string, code?: string): Promise<void> {
  const client = stateClient();
  if (client) {
    if (code) {
      await evalCommandScript(
        'timeline-room-delete-v1',
        `redis.call('DEL', KEYS[1])
         redis.call('ZREM', KEYS[2], ARGV[1])
         redis.call('ZREM', KEYS[3], ARGV[1])
         if redis.call('GET', KEYS[4]) == ARGV[1] then
           redis.call('DEL', KEYS[4])
         end
         return 1`,
        [roomKey(id), dueKey(), TIMELINE_FRIEND_PRESENCE_KEY(), codeKey(code)],
        [id],
      );
      return;
    }
    await client
      .multi()
      .del(roomKey(id))
      .zRem(dueKey(), id)
      .zRem(TIMELINE_FRIEND_PRESENCE_KEY(), id)
      .exec();
    return;
  }
  const existing = fallbackRooms.get(id);
  fallbackRooms.delete(id);
  const targetCode = code ?? existing?.code;
  if (targetCode && fallbackCodes.get(targetCode)?.roomId === id) {
    fallbackCodes.delete(targetCode);
  }
}

export async function listDueTimelineRoomIds(now = Date.now(), limit = 64): Promise<string[]> {
  const client = stateClient();
  if (client) {
    return await client.zRangeByScore(dueKey(), '-inf', now, { LIMIT: { offset: 0, count: limit } });
  }
  const due: Array<[string, number]> = [];
  for (const [id, item] of fallbackRooms) {
    if (item.phase !== 'closed' && item.deadline <= now) {
      due.push([id, item.deadline]);
    }
  }
  due.sort((a, b) => a[1] - b[1]);
  return due.slice(0, limit).map(([id]) => id);
}

export async function countActiveTimelineFriend(now = Date.now()): Promise<number> {
  const client = stateClient();
  if (client) {
    return client.zCount(TIMELINE_FRIEND_PRESENCE_KEY(), now + 1, '+inf');
  }
  let count = 0;
  for (const item of fallbackRooms.values()) {
    if (
      item.expiresAt > now &&
      item.deadline > now &&
      (item.phase === 'waiting' || item.phase === 'playing')
    ) {
      count++;
    }
  }
  return count;
}

export async function readTimelineRoomDraft(
  roomId: string,
  gameId: string,
): Promise<{ revision: number; order: string[] } | undefined> {
  const client = stateClient();
  if (client) {
    const raw = await client.get(draftKey(roomId, gameId));
    return raw ? (JSON.parse(raw) as { revision: number; order: string[] }) : undefined;
  }
  const key = `${roomId}:${gameId}`;
  const item = fallbackDrafts.get(key);
  if (!item || item.expiresAt <= Date.now()) {
    fallbackDrafts.delete(key);
    return undefined;
  }
  return JSON.parse(item.value) as { revision: number; order: string[] };
}

export async function writeTimelineRoomDraft(
  roomId: string,
  gameId: string,
  draft: { revision: number; order: string[] },
  deadline: number,
): Promise<void> {
  const now = Date.now();
  const ttl = Math.max(60, Math.ceil((deadline - now) / 1000) + 60);
  const raw = JSON.stringify(draft);
  const client = stateClient();
  if (client) {
    await client.set(draftKey(roomId, gameId), raw, { EX: ttl });
    return;
  }
  setBounded(fallbackDrafts, `${roomId}:${gameId}`, { value: raw, expiresAt: now + ttl * 1000 }, now);
}

export async function clearTimelineRoomDrafts(roomId: string, gameIds: string[]): Promise<void> {
  if (!gameIds.length) return;
  const client = stateClient();
  if (client) {
    await client.del(gameIds.map((gid) => draftKey(roomId, gid)));
    return;
  }
  for (const gid of gameIds) {
    fallbackDrafts.delete(`${roomId}:${gid}`);
  }
}
