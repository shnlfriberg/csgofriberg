import { redisKey } from '../../../server/src/redis';
import {
  deleteStateWithOptionalSlot,
  releaseRedisCode,
  requireStateClient,
  reserveRedisCode,
  setBoundedEntry,
  type FallbackValueEntry,
} from '../../../server/src/services/activeStore';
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

const fallbackRooms = new Map<
  string,
  { value: string; expiresAt: number; deadline: number; phase: TimelineRoomPhase; code: string }
>();
const fallbackCodes = new Map<string, FallbackValueEntry>();
const fallbackDrafts = new Map<string, FallbackValueEntry>();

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

export async function reserveTimelineRoomCode(
  code: string,
  roomId: string,
  ttlSeconds: number,
): Promise<boolean> {
  return reserveRedisCode(codeKey(code), roomId, ttlSeconds, fallbackCodes, code);
}

export async function releaseTimelineRoomCode(code: string, roomId: string): Promise<void> {
  return releaseRedisCode(codeKey(code), roomId, fallbackCodes, code);
}

export async function findTimelineRoomIdByCode(code: string): Promise<string | null> {
  const client = requireStateClient();
  if (client) {
    return await client.get(codeKey(code));
  }
  const item = fallbackCodes.get(code);
  if (!item || item.expiresAt <= Date.now()) {
    fallbackCodes.delete(code);
    return null;
  }
  return item.value;
}

export async function readTimelineRoom(id: string): Promise<TimelineRoomRecord | null> {
  const client = requireStateClient();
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
  const client = requireStateClient();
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
  setBoundedEntry(
    fallbackRooms,
    room.id,
    { value: raw, expiresAt: fallbackExpiresAt, deadline: room.deadline, phase: room.phase, code: room.code },
    now,
  );
  setBoundedEntry(fallbackCodes, room.code, { value: room.id, expiresAt: fallbackExpiresAt }, now);
}

export async function deleteTimelineRoom(id: string, code?: string): Promise<void> {
  const client = requireStateClient();
  if (client) {
    await deleteStateWithOptionalSlot({
      gameKey: roomKey(id),
      member: id,
      presenceZsetKey: TIMELINE_FRIEND_PRESENCE_KEY(),
      extraZsetKeys: [dueKey()],
      slotKey: code ? codeKey(code) : null,
    });
    return;
  }
  const existing = fallbackRooms.get(id);
  fallbackRooms.delete(id);
  const targetCode = code ?? existing?.code;
  if (targetCode && fallbackCodes.get(targetCode)?.value === id) {
    fallbackCodes.delete(targetCode);
  }
}

export async function listDueTimelineRoomIds(now = Date.now(), limit = 64): Promise<string[]> {
  const client = requireStateClient();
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
  const client = requireStateClient();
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
  const client = requireStateClient();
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
  const client = requireStateClient();
  if (client) {
    await client.set(draftKey(roomId, gameId), raw, { EX: ttl });
    return;
  }
  setBoundedEntry(fallbackDrafts, `${roomId}:${gameId}`, { value: raw, expiresAt: now + ttl * 1000 }, now);
}

export async function clearTimelineRoomDrafts(roomId: string, gameIds: string[]): Promise<void> {
  if (!gameIds.length) return;
  const client = requireStateClient();
  if (client) {
    await client.del(gameIds.map((gid) => draftKey(roomId, gid)));
    return;
  }
  for (const gid of gameIds) {
    fallbackDrafts.delete(`${roomId}:${gid}`);
  }
}
