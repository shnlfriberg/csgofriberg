import { config } from '../config';
import { evalCommandScript, redis, redisKey } from '../redis';
import type { Owner, Scene } from './games';

export interface ChainRosterItem {
  id: number;
  nickname: string;
  person: string;
  generation: number;
}

export interface ChainPositionState {
  family: string;
  answers: string[];
  turn: number;
  active: number;
  first: number;
  clocks: number[];
  startingLives?: number;
  end: 'timeout' | 'full' | 'outOfLives' | null;
}

export interface ActiveChainSeat {
  side: number;
  owner: string;
  careerOwner: string;
  name: string;
  score: number;
  outcome: string | null;
}

export interface ActiveChainMove {
  requestId: string;
  side: number;
  turn: number;
  playerId: number;
  person: string | null;
  accepted: string | null;
  nickname: string;
  verdict: string;
  at: number;
  remaining: number;
}

export interface ActiveChainGame {
  id: string;
  version: string;
  topic: string;
  scene: Scene;
  roomId: string | null;
  createdAt: number;
  deadline: number;
  position: ChainPositionState;
  seats: ActiveChainSeat[];
  moves: ActiveChainMove[];
}

export interface ChainRoomSeat extends Owner {
  ready: boolean;
  vote: boolean;
  away: number | null;
}

export type ChainRoomPhase = 'waiting' | 'confirm' | 'playing' | 'finished';

export interface ActiveChainRoom {
  id: string;
  code: string | null;
  phase: ChainRoomPhase;
  scene: 'match' | 'friend';
  round: string;
  gameId: string | null;
  seats: ChainRoomSeat[];
  until: number;
  revision: number;
}

export interface ActiveChainQueueEntry {
  owner: string;
  joinedAt: number;
  expiresAt: number;
  ticket: string;
  payload: Owner;
}

export const CHAIN_SOLO_PRESENCE_KEY = () => redisKey('presence:chain:solo');
export const CHAIN_ROOMS_PRESENCE_KEY = () => redisKey('presence:chain:rooms');

const ACTIVE_GAMES_KEY = () => redisKey('chain:games:active');
const ROOMS_DUE_KEY = () => redisKey('chain:rooms:due');
const QUEUE_ORDER_KEY = () => redisKey('chain:queue:order');

const gameKey = (id: string) => redisKey(`chain:game:${id}`);
const rosterKey = (id: string) => redisKey(`chain:game:roster:${id}`);
const soloSlotKey = (ownerKey: string) => redisKey(`chain:solo:slot:${ownerKey}`);
const roomKey = (id: string) => redisKey(`chain:room:${id}`);
const roomCodeKey = (code: string) => redisKey(`chain:room:code:${code}`);
const queueEntryKey = (ownerKey: string) => redisKey(`chain:queue:entry:${ownerKey}`);

const FALLBACK_MAX_ENTRIES = 10_000;
const GAME_TTL_BUFFER_SECONDS = 7_200;
const ROOM_TTL_BUFFER_SECONDS = 600;
const ROOM_PRESENCE_MIN_MS = 600_000;

const fallbackGames = new Map<
  string,
  { value: string; expiresAt: number; deadline: number; scene: Scene }
>();
const fallbackRosters = new Map<string, { value: string; expiresAt: number }>();
const fallbackSoloSlots = new Map<string, { value: string; expiresAt: number }>();
const fallbackRooms = new Map<
  string,
  { value: string; expiresAt: number; dueAt: number; presenceExpiresAt: number; phase: ChainRoomPhase }
>();
const fallbackRoomCodes = new Map<string, { value: string; expiresAt: number }>();
const fallbackQueue = new Map<
  string,
  { value: string; expiresAt: number; joinedAt: number; entryExpiresAt: number }
>();

function stateClient() {
  const client = redis();
  if (!client && config.redisRequired) throw new Error('REDIS_UNAVAILABLE');
  return client;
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

function gameTtlSeconds(deadline: number, now: number): number {
  return Math.max(GAME_TTL_BUFFER_SECONDS, Math.ceil((deadline - now) / 1000) + GAME_TTL_BUFFER_SECONDS);
}

export function roomDueAt(room: ActiveChainRoom): number {
  return Math.min(
    room.until,
    ...(room.phase === 'waiting' ? room.seats.flatMap((s) => (s.away === null ? [] : [s.away])) : []),
  );
}

function roomTtlSeconds(until: number, now: number): number {
  return Math.max(300, Math.ceil((until - now) / 1000) + ROOM_TTL_BUFFER_SECONDS);
}

function roomPresenceExpiresAt(room: ActiveChainRoom, now: number): number {
  if (room.phase === 'waiting' || room.phase === 'confirm' || room.phase === 'playing') {
    return Math.max(room.until, now + ROOM_PRESENCE_MIN_MS);
  }
  return 0;
}

// ============================================================================
// Active Games
// ============================================================================

export async function createActiveChainGame(
  game: ActiveChainGame,
  roster: ChainRosterItem[],
): Promise<void> {
  const now = Date.now();
  const ttl = gameTtlSeconds(game.deadline, now);
  const rawGame = JSON.stringify(game);
  const rawRoster = JSON.stringify(roster);
  const soloOwner = game.scene === 'solo' ? game.seats[0]?.careerOwner : null;
  const client = stateClient();
  if (client) {
    const batch = client
      .multi()
      .set(gameKey(game.id), rawGame, { EX: ttl })
      .set(rosterKey(game.id), rawRoster, { EX: ttl })
      .zAdd(ACTIVE_GAMES_KEY(), { score: game.deadline, value: game.id });
    if (soloOwner) {
      batch
        .set(soloSlotKey(soloOwner), game.id, { EX: ttl })
        .zAdd(CHAIN_SOLO_PRESENCE_KEY(), { score: game.deadline, value: game.id });
    }
    await batch.exec();
    return;
  }
  const fallbackExpiresAt = now + ttl * 1000;
  setBounded(
    fallbackGames,
    game.id,
    { value: rawGame, expiresAt: fallbackExpiresAt, deadline: game.deadline, scene: game.scene },
    now,
  );
  setBounded(fallbackRosters, game.id, { value: rawRoster, expiresAt: fallbackExpiresAt }, now);
  if (soloOwner) {
    setBounded(fallbackSoloSlots, soloOwner, { value: game.id, expiresAt: fallbackExpiresAt }, now);
  }
}

export async function saveActiveChainGame(game: ActiveChainGame): Promise<void> {
  const now = Date.now();
  const ttl = gameTtlSeconds(game.deadline, now);
  const rawGame = JSON.stringify(game);
  const client = stateClient();
  if (client) {
    const batch = client
      .multi()
      .set(gameKey(game.id), rawGame, { EX: ttl })
      .zAdd(ACTIVE_GAMES_KEY(), { score: game.deadline, value: game.id });
    if (game.scene === 'solo') {
      batch.zAdd(CHAIN_SOLO_PRESENCE_KEY(), { score: game.deadline, value: game.id });
    }
    await batch.exec();
    return;
  }
  const fallbackExpiresAt = now + ttl * 1000;
  setBounded(
    fallbackGames,
    game.id,
    { value: rawGame, expiresAt: fallbackExpiresAt, deadline: game.deadline, scene: game.scene },
    now,
  );
}

export async function saveActiveChainRoster(
  id: string,
  roster: ChainRosterItem[],
  deadline: number,
): Promise<void> {
  const now = Date.now();
  const ttl = gameTtlSeconds(deadline, now);
  const rawRoster = JSON.stringify(roster);
  const client = stateClient();
  if (client) {
    await client.set(rosterKey(id), rawRoster, { EX: ttl });
    return;
  }
  setBounded(fallbackRosters, id, { value: rawRoster, expiresAt: now + ttl * 1000 }, now);
}

export async function readActiveChainGame(id: string): Promise<ActiveChainGame | null> {
  const client = stateClient();
  if (client) {
    const raw = await client.get(gameKey(id));
    return raw ? (JSON.parse(raw) as ActiveChainGame) : null;
  }
  const item = fallbackGames.get(id);
  if (!item || item.expiresAt <= Date.now()) return null;
  return JSON.parse(item.value) as ActiveChainGame;
}

export async function readActiveChainRoster(id: string): Promise<ChainRosterItem[] | null> {
  const client = stateClient();
  if (client) {
    const raw = await client.get(rosterKey(id));
    return raw ? (JSON.parse(raw) as ChainRosterItem[]) : null;
  }
  const item = fallbackRosters.get(id);
  if (!item || item.expiresAt <= Date.now()) return null;
  return JSON.parse(item.value) as ChainRosterItem[];
}

export async function readActiveChainSoloSlot(ownerKey: string): Promise<string | null> {
  const client = stateClient();
  if (client) {
    return await client.get(soloSlotKey(ownerKey));
  }
  const item = fallbackSoloSlots.get(ownerKey);
  if (!item || item.expiresAt <= Date.now()) return null;
  return item.value;
}

export async function transferActiveChainSoloSlot(
  oldOwnerKey: string,
  nextOwnerKey: string,
  gameId: string,
  deadline: number,
): Promise<void> {
  const now = Date.now();
  const ttl = gameTtlSeconds(deadline, now);
  const client = stateClient();
  if (client) {
    await evalCommandScript(
      'chain-solo-slot-transfer-v1',
      `if redis.call('GET', KEYS[1]) == ARGV[1] then
         redis.call('DEL', KEYS[1])
       end
       redis.call('SET', KEYS[2], ARGV[1], 'NX', 'EX', tonumber(ARGV[2]))
       return 1`,
      [soloSlotKey(oldOwnerKey), soloSlotKey(nextOwnerKey)],
      [gameId, String(ttl)],
    );
    return;
  }
  if (fallbackSoloSlots.get(oldOwnerKey)?.value === gameId) {
    fallbackSoloSlots.delete(oldOwnerKey);
  }
  const existing = fallbackSoloSlots.get(nextOwnerKey);
  if (!existing || existing.expiresAt <= now) {
    setBounded(fallbackSoloSlots, nextOwnerKey, { value: gameId, expiresAt: now + ttl * 1000 }, now);
  }
}

export async function deleteActiveChainGame(
  game: Pick<ActiveChainGame, 'id' | 'scene' | 'seats'>,
): Promise<void> {
  const slotOwner = game.scene === 'solo' ? game.seats[0]?.careerOwner : null;
  const client = stateClient();
  if (client) {
    const keys = [gameKey(game.id), rosterKey(game.id), ACTIVE_GAMES_KEY(), CHAIN_SOLO_PRESENCE_KEY()];
    if (slotOwner) keys.push(soloSlotKey(slotOwner));
    await evalCommandScript(
      'chain-active-game-delete-v1',
      `redis.call('DEL', KEYS[1], KEYS[2])
       redis.call('ZREM', KEYS[3], ARGV[1])
       redis.call('ZREM', KEYS[4], ARGV[1])
       if #KEYS >= 5 and redis.call('GET', KEYS[5]) == ARGV[1] then
         redis.call('DEL', KEYS[5])
       end
       return 1`,
      keys,
      [game.id],
    );
    return;
  }
  fallbackGames.delete(game.id);
  fallbackRosters.delete(game.id);
  if (slotOwner && fallbackSoloSlots.get(slotOwner)?.value === game.id) {
    fallbackSoloSlots.delete(slotOwner);
  }
}

export async function listActiveChainGameIds(limit = 500): Promise<string[]> {
  const client = stateClient();
  if (client) {
    return await client.zRange(ACTIVE_GAMES_KEY(), 0, limit - 1);
  }
  const now = Date.now();
  const ids: string[] = [];
  for (const [id, item] of fallbackGames) {
    if (item.expiresAt <= now) continue;
    ids.push(id);
    if (ids.length >= limit) break;
  }
  return ids;
}

export async function listOverdueChainGameIds(now = Date.now(), limit = 80): Promise<string[]> {
  const client = stateClient();
  if (client) {
    return await client.zRangeByScore(ACTIVE_GAMES_KEY(), '-inf', now, {
      LIMIT: { offset: 0, count: limit },
    });
  }
  const overdue: Array<{ id: string; deadline: number }> = [];
  for (const [id, item] of fallbackGames) {
    if (item.expiresAt <= now) continue;
    if (item.deadline <= now) overdue.push({ id, deadline: item.deadline });
  }
  overdue.sort((a, b) => a.deadline - b.deadline);
  return overdue.slice(0, limit).map((x) => x.id);
}

export async function listOverdueChainSoloGameIds(now = Date.now(), limit = 80): Promise<string[]> {
  const client = stateClient();
  if (client) {
    return await client.zRangeByScore(CHAIN_SOLO_PRESENCE_KEY(), '-inf', now, {
      LIMIT: { offset: 0, count: limit },
    });
  }
  const overdue: Array<{ id: string; deadline: number }> = [];
  for (const [id, item] of fallbackGames) {
    if (item.expiresAt <= now) continue;
    if (item.scene === 'solo' && item.deadline <= now) overdue.push({ id, deadline: item.deadline });
  }
  overdue.sort((a, b) => a.deadline - b.deadline);
  return overdue.slice(0, limit).map((x) => x.id);
}

export async function countActiveChainSolo(now = Date.now()): Promise<number> {
  const client = stateClient();
  if (client) return client.zCount(CHAIN_SOLO_PRESENCE_KEY(), now + 1, '+inf');
  let count = 0;
  for (const item of fallbackGames.values()) {
    if (item.scene === 'solo' && item.expiresAt > now && item.deadline > now) count++;
  }
  return count;
}

export async function countActiveChainGameStats(
  now = Date.now(),
): Promise<{ solo: number; overdue: number }> {
  const client = stateClient();
  if (client) {
    const [solo, overdue] = await Promise.all([
      client.zCard(CHAIN_SOLO_PRESENCE_KEY()),
      client.zCount(ACTIVE_GAMES_KEY(), '-inf', now),
    ]);
    return { solo, overdue };
  }
  let solo = 0;
  let overdue = 0;
  for (const item of fallbackGames.values()) {
    if (item.expiresAt <= now) continue;
    if (item.scene === 'solo') solo++;
    if (item.deadline <= now) overdue++;
  }
  return { solo, overdue };
}

// ============================================================================
// Active Rooms & 5-Digit Room Codes
// ============================================================================

export async function reserveChainRoomCode(
  code: string,
  roomId: string,
  ttlSeconds: number,
): Promise<boolean> {
  const ttl = Math.max(60, Math.ceil(ttlSeconds));
  const client = stateClient();
  if (client) {
    const ok = await client.set(roomCodeKey(code), roomId, { NX: true, EX: ttl });
    return Boolean(ok);
  }
  const now = Date.now();
  const existing = fallbackRoomCodes.get(code);
  if (existing && existing.expiresAt > now) return false;
  setBounded(fallbackRoomCodes, code, { value: roomId, expiresAt: now + ttl * 1000 }, now);
  return true;
}

export async function releaseChainRoomCode(code: string, roomId: string): Promise<void> {
  const client = stateClient();
  if (client) {
    await evalCommandScript(
      'chain-room-code-release-v1',
      `if redis.call('GET', KEYS[1]) == ARGV[1] then
         return redis.call('DEL', KEYS[1])
       else
         return 0
       end`,
      [roomCodeKey(code)],
      [roomId],
    );
    return;
  }
  if (fallbackRoomCodes.get(code)?.value === roomId) {
    fallbackRoomCodes.delete(code);
  }
}

export async function findChainRoomIdByCode(code: string): Promise<string | null> {
  const client = stateClient();
  if (client) {
    return await client.get(roomCodeKey(code));
  }
  const item = fallbackRoomCodes.get(code);
  if (!item || item.expiresAt <= Date.now()) return null;
  return item.value;
}

export async function readActiveChainRoom(id: string): Promise<ActiveChainRoom | null> {
  const client = stateClient();
  if (client) {
    const raw = await client.get(roomKey(id));
    return raw ? (JSON.parse(raw) as ActiveChainRoom) : null;
  }
  const item = fallbackRooms.get(id);
  if (!item || item.expiresAt <= Date.now()) return null;
  return JSON.parse(item.value) as ActiveChainRoom;
}

export async function saveActiveChainRoom(room: ActiveChainRoom): Promise<void> {
  const now = Date.now();
  const dueAt = roomDueAt(room);
  const ttl = roomTtlSeconds(room.until, now);
  const presenceExpiresAt = roomPresenceExpiresAt(room, now);
  const raw = JSON.stringify(room);
  const client = stateClient();
  if (client) {
    const batch = client
      .multi()
      .set(roomKey(room.id), raw, { EX: ttl })
      .zAdd(ROOMS_DUE_KEY(), { score: dueAt, value: room.id });
    if (presenceExpiresAt > 0) {
      batch.zAdd(CHAIN_ROOMS_PRESENCE_KEY(), { score: presenceExpiresAt, value: room.id });
    } else {
      batch.zRem(CHAIN_ROOMS_PRESENCE_KEY(), room.id);
    }
    if (room.code) {
      batch.expire(roomCodeKey(room.code), ttl);
    }
    await batch.exec();
    return;
  }
  const fallbackExpiresAt = now + ttl * 1000;
  setBounded(
    fallbackRooms,
    room.id,
    { value: raw, expiresAt: fallbackExpiresAt, dueAt, presenceExpiresAt, phase: room.phase },
    now,
  );
  if (room.code && fallbackRoomCodes.get(room.code)?.value === room.id) {
    setBounded(fallbackRoomCodes, room.code, { value: room.id, expiresAt: fallbackExpiresAt }, now);
  }
}

export async function deleteActiveChainRoom(id: string, code?: string | null): Promise<void> {
  const client = stateClient();
  if (client) {
    if (code) {
      await evalCommandScript(
        'chain-room-delete-v1',
        `redis.call('DEL', KEYS[1])
         redis.call('ZREM', KEYS[2], ARGV[1])
         redis.call('ZREM', KEYS[3], ARGV[1])
         if redis.call('GET', KEYS[4]) == ARGV[1] then
           redis.call('DEL', KEYS[4])
         end
         return 1`,
        [roomKey(id), ROOMS_DUE_KEY(), CHAIN_ROOMS_PRESENCE_KEY(), roomCodeKey(code)],
        [id],
      );
      return;
    }
    await client
      .multi()
      .del(roomKey(id))
      .zRem(ROOMS_DUE_KEY(), id)
      .zRem(CHAIN_ROOMS_PRESENCE_KEY(), id)
      .exec();
    return;
  }
  fallbackRooms.delete(id);
  if (code && fallbackRoomCodes.get(code)?.value === id) {
    fallbackRoomCodes.delete(code);
  }
}

export async function listDueChainRoomIds(now = Date.now(), limit = 80): Promise<string[]> {
  const client = stateClient();
  if (client) {
    return await client.zRangeByScore(ROOMS_DUE_KEY(), '-inf', now, {
      LIMIT: { offset: 0, count: limit },
    });
  }
  const due: Array<{ id: string; dueAt: number }> = [];
  for (const [id, item] of fallbackRooms) {
    if (item.expiresAt <= now) continue;
    if (item.dueAt <= now) due.push({ id, dueAt: item.dueAt });
  }
  due.sort((a, b) => a.dueAt - b.dueAt);
  return due.slice(0, limit).map((x) => x.id);
}

export async function countActiveChainRooms(now = Date.now()): Promise<number> {
  const client = stateClient();
  if (client) return client.zCount(CHAIN_ROOMS_PRESENCE_KEY(), now + 1, '+inf');
  let count = 0;
  for (const item of fallbackRooms.values()) {
    if (item.expiresAt > now && item.presenceExpiresAt > now) count++;
  }
  return count;
}

export async function countActiveChainRoomStats(
  now = Date.now(),
): Promise<{ waiting: number; playing: number }> {
  const client = stateClient();
  if (client) {
    const ids = await client.zRange(ROOMS_DUE_KEY(), 0, 999);
    if (!ids.length) return { waiting: 0, playing: 0 };
    const raws = await client.mGet(ids.map((id) => roomKey(id)));
    let waiting = 0;
    let playing = 0;
    const stale: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      const raw = raws[i];
      if (!raw) {
        stale.push(ids[i]);
        continue;
      }
      try {
        const room = JSON.parse(raw) as ActiveChainRoom;
        if (room.phase === 'waiting' || room.phase === 'confirm') waiting++;
        else if (room.phase === 'playing') playing++;
      } catch {
        stale.push(ids[i]);
      }
    }
    if (stale.length) {
      await client
        .multi()
        .zRem(ROOMS_DUE_KEY(), stale)
        .zRem(CHAIN_ROOMS_PRESENCE_KEY(), stale)
        .exec();
    }
    return { waiting, playing };
  }
  let waiting = 0;
  let playing = 0;
  for (const item of fallbackRooms.values()) {
    if (item.expiresAt <= now) continue;
    if (item.phase === 'waiting' || item.phase === 'confirm') waiting++;
    else if (item.phase === 'playing') playing++;
  }
  return { waiting, playing };
}

// ============================================================================
// Matchmaking Queue
// ============================================================================

export async function getQueueEntry(
  ownerKey: string,
  now = Date.now(),
): Promise<ActiveChainQueueEntry | null> {
  const client = stateClient();
  if (client) {
    const raw = await client.get(queueEntryKey(ownerKey));
    if (!raw) return null;
    const entry = JSON.parse(raw) as ActiveChainQueueEntry;
    return entry.expiresAt > now ? entry : null;
  }
  const item = fallbackQueue.get(ownerKey);
  if (!item || item.expiresAt <= now || item.entryExpiresAt <= now) return null;
  return JSON.parse(item.value) as ActiveChainQueueEntry;
}

export async function setQueueEntry(entry: ActiveChainQueueEntry): Promise<void> {
  const now = Date.now();
  const ttl = Math.max(30, Math.ceil((entry.expiresAt - now) / 1000) + 30);
  const raw = JSON.stringify(entry);
  const client = stateClient();
  if (client) {
    await client
      .multi()
      .set(queueEntryKey(entry.owner), raw, { EX: ttl })
      .zAdd(QUEUE_ORDER_KEY(), { score: entry.joinedAt, value: entry.owner })
      .exec();
    return;
  }
  setBounded(
    fallbackQueue,
    entry.owner,
    {
      value: raw,
      expiresAt: now + ttl * 1000,
      joinedAt: entry.joinedAt,
      entryExpiresAt: entry.expiresAt,
    },
    now,
  );
}

export async function removeQueueEntries(ownerKeys: string[]): Promise<void> {
  const unique = [...new Set(ownerKeys.filter(Boolean))];
  if (!unique.length) return;
  const client = stateClient();
  if (client) {
    await client
      .multi()
      .del(unique.map((k) => queueEntryKey(k)))
      .zRem(QUEUE_ORDER_KEY(), unique)
      .exec();
    return;
  }
  for (const key of unique) fallbackQueue.delete(key);
}

export async function listQueueEntries(
  now = Date.now(),
  limit = 64,
): Promise<ActiveChainQueueEntry[]> {
  const client = stateClient();
  if (client) {
    const owners = await client.zRange(QUEUE_ORDER_KEY(), 0, Math.max(limit * 2, 128) - 1);
    if (!owners.length) return [];
    const raws = await client.mGet(owners.map((k) => queueEntryKey(k)));
    const active: ActiveChainQueueEntry[] = [];
    const expired: string[] = [];
    for (let i = 0; i < owners.length; i++) {
      const raw = raws[i];
      if (!raw) {
        expired.push(owners[i]);
        continue;
      }
      try {
        const parsed = JSON.parse(raw) as ActiveChainQueueEntry;
        if (parsed.expiresAt <= now) {
          expired.push(owners[i]);
        } else {
          active.push(parsed);
        }
      } catch {
        expired.push(owners[i]);
      }
    }
    if (expired.length) await removeQueueEntries(expired);
    active.sort((a, b) => a.joinedAt - b.joinedAt || a.owner.localeCompare(b.owner));
    return active.slice(0, limit);
  }
  const active: ActiveChainQueueEntry[] = [];
  for (const [owner, item] of fallbackQueue) {
    if (item.expiresAt <= now || item.entryExpiresAt <= now) {
      fallbackQueue.delete(owner);
      continue;
    }
    active.push(JSON.parse(item.value) as ActiveChainQueueEntry);
  }
  active.sort((a, b) => a.joinedAt - b.joinedAt || a.owner.localeCompare(b.owner));
  return active.slice(0, limit);
}

export async function countActiveQueue(now = Date.now()): Promise<number> {
  const entries = await listQueueEntries(now, 1000);
  return entries.length;
}
