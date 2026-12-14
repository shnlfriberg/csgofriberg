import { randomUUID } from 'node:crypto';
import { db } from '../../../server/src/db/knex';
import { HttpError } from '../../../server/src/middleware/common';
import { withKeyLock } from '../../../server/src/services/keyLock';
import { NUMERIC_ROOM_CODE_PATTERN, randomNumericRoomCode } from '../../../server/src/rooms/kernel/codes';
import { claimOnce, lookupOccupancy, releaseOccupancy, resolveOccupancy } from '../../../server/src/rooms/kernel/occupancy';
import { onlineIdentities, watchScope } from '../../../server/src/rooms/kernel/presence';
import { assertRankedEligible } from '../../../server/src/services/matchmakingRestriction';
import { getMatchmakingCooldown } from '../../../server/src/services/matchmakingCooldown';
import { recordMatchWait } from '../../../server/src/services/trafficMetrics';
import { getKernelIo } from '../../../server/src/rooms/kernel/registry';
import { identityChannel } from '../../../server/src/rooms/kernel/broadcast';
import { createGame, gameState, guessSchema, type Owner } from './games';
import {
  deleteActiveChainRoom,
  findChainRoomIdByCode,
  getQueueEntry,
  listDueChainRoomIds,
  listQueueEntries,
  readActiveChainRoom,
  releaseChainRoomCode,
  removeQueueEntries,
  reserveChainRoomCode,
  roomDueAt,
  saveActiveChainRoom,
  setQueueEntry,
  type ActiveChainRoom,
  type ChainRoomSeat,
} from './activeStore';
import { z } from 'zod';

const GAME = 'cs-chain' as const;
const WAIT = 30 * 60000,
  RESULT = 5 * 60000,
  GRACE = 30000;
const ref = (id: string) => ({ game: GAME, roomId: id });
export const channel = (id: string) => 'chain:' + id;
export const notify = (id: string) => getKernelIo()?.to(channel(id)).emit('chain:changed', { id });
export const online = async (id: string) => (await onlineIdentities([watchScope(GAME, id)]))[0];
type DeadlineListener = (id: string, dueAt: number | null) => void;
const deadlineListeners = new Set<DeadlineListener>();
export function onRoomDeadline(listener: DeadlineListener) {
  deadlineListeners.add(listener);
  return () => {
    deadlineListeners.delete(listener);
  };
}
function emitDeadline(id: string, dueAt: number | null) {
  for (const listener of deadlineListeners) listener(id, dueAt);
}
type Seat = ChainRoomSeat;
type Room = ActiveChainRoom;

const seat = (o: Owner): Seat => ({
  key: o.key,
  name: o.name,
  userId: o.userId,
  ready: false,
  vote: false,
  away: Date.now() + GRACE,
});
const missing = () => new HttpError(404, 'GAME_NOT_FOUND');
const stale = () => new HttpError(409, 'STALE_ROUND');

async function loadRoom(id: string): Promise<{ room: Room; legacy: boolean } | null> {
  const active = await readActiveChainRoom(id);
  if (active) return { room: active, legacy: false };
  const row = await db('chain_rooms').where({ id }).first('payload');
  if (!row) return null;
  return { room: JSON.parse(row.payload) as Room, legacy: true };
}

async function persistRoom(r: Room, legacy: boolean) {
  r.revision++;
  const nextDue = roomDueAt(r);
  if (legacy) {
    await db('chain_rooms')
      .where({ id: r.id })
      .update({ status: r.phase, due_at: nextDue, payload: JSON.stringify(r) });
  } else {
    await saveActiveChainRoom(r);
  }
  emitDeadline(r.id, nextDue);
  notify(r.id);
}

async function removeSeats(r: Room, keys: string[], legacy: boolean) {
  r.seats = r.seats.filter((s) => !keys.includes(s.key));
  if (r.seats.length && r.phase === 'waiting') {
    await persistRoom(r, legacy);
    if (keys.length) await releaseOccupancy(ref(r.id), keys);
  } else {
    const allToRelease = [...new Set([...keys, ...r.seats.map((s) => s.key)])];
    if (legacy) {
      await db('chain_rooms').where({ id: r.id }).del();
    } else {
      await deleteActiveChainRoom(r.id, r.code);
    }
    emitDeadline(r.id, null);
    if (allToRelease.length) await releaseOccupancy(ref(r.id), allToRelease);
    notify(r.id);
  }
}

async function insertRoom(
  owners: Owner[],
  scene: 'match' | 'friend',
  id: string,
  codeFactory = () => randomNumericRoomCode(),
) {
  const now = Date.now();
  const r: Room = {
    id,
    code: null,
    phase: scene === 'friend' ? 'waiting' : 'confirm',
    scene,
    round: randomUUID(),
    gameId: null,
    seats: owners.map(seat),
    until: now + (scene === 'friend' ? WAIT : GRACE),
    revision: 0,
  };
  const ttlSeconds = Math.max(300, Math.ceil((r.until - now) / 1000) + 600);
  if (scene === 'friend') {
    for (let i = 0; i < 50; i++) {
      const code = codeFactory();
      if (await reserveChainRoomCode(code, id, ttlSeconds)) {
        r.code = code;
        break;
      }
    }
    if (!r.code) throw new HttpError(503, 'ROOM_ID_EXHAUSTED');
  }
  const ownerKeys = owners.map((o) => o.key);
  const claimed = await claimOnce(ref(id), ownerKeys);
  if (!claimed.ok) {
    if (r.code) await releaseChainRoomCode(r.code, id);
    throw new HttpError(409, 'ALREADY_IN_ROOM', { occupied: claimed.conflict });
  }
  try {
    await saveActiveChainRoom(r);
  } catch (err) {
    await releaseOccupancy(ref(id), ownerKeys).catch(() => {});
    if (r.code) await releaseChainRoomCode(r.code, id).catch(() => {});
    throw err;
  }
  await removeQueueEntries(ownerKeys);
  emitDeadline(id, roomDueAt(r));
  return id;
}

export async function createRoom(owner: Owner, id: string, codeFactory?: () => string) {
  await resolveOccupancy(owner.key);
  return withKeyLock('chain:room:' + id, async () => {
    const loaded = await loadRoom(id);
    if (loaded) {
      if (!loaded.room.seats.some((s) => s.key === owner.key)) throw missing();
      return id;
    }
    return insertRoom([owner], 'friend', id, codeFactory);
  });
}

export async function describeRoom(id: string) {
  const loaded = await loadRoom(id);
  if (!loaded) return null;
  return { status: loaded.room.phase, ...(loaded.room.code ? { code: loaded.room.code } : {}) };
}

export async function isMember(id: string, key: string) {
  const loaded = await loadRoom(id);
  return !!loaded && loaded.room.seats.some((s) => s.key === key);
}

export async function checkDeadline(id: string) {
  return withKeyLock('chain:room:' + id, async () => {
    const loaded = await loadRoom(id);
    if (!loaded) return;
    const { room: r, legacy } = loaded;
    const now = Date.now();
    if (roomDueAt(r) > now) return;
    if (r.phase === 'playing' && r.gameId) {
      const g = await gameState(db, r.gameId, null);
      if (g.finished) {
        r.phase = 'finished';
        r.until = now + RESULT;
      } else r.until = g.deadline;
      await persistRoom(r, legacy);
      return;
    }
    if (r.until <= now) {
      await removeSeats(
        r,
        r.seats.map((s) => s.key),
        legacy,
      );
    } else {
      const connected = await online(id);
      const expired = r.seats.filter((s) => s.away !== null && s.away <= now);
      for (const s of expired) if (connected.has(s.key)) s.away = null;
      await removeSeats(
        r,
        expired.filter((s) => !connected.has(s.key)).map((s) => s.key),
        legacy,
      );
    }
  });
}

export async function joinRoom(o: Owner, code: string) {
  if (!NUMERIC_ROOM_CODE_PATTERN.test(code)) throw new HttpError(400, 'VALIDATION_FAILED');
  await resolveOccupancy(o.key);
  let roomId = await findChainRoomIdByCode(code);
  if (!roomId) {
    const row = await db('chain_rooms').where({ code }).first('id');
    roomId = row?.id ?? null;
  }
  if (!roomId) throw missing();
  await checkDeadline(roomId);
  return withKeyLock('chain:room:' + roomId, async () => {
    const loaded = await loadRoom(roomId!);
    if (!loaded) throw missing();
    const { room: r, legacy } = loaded;
    if (r.seats.some((s) => s.key === o.key)) return r.id;
    if (r.phase !== 'waiting' || r.seats.length === 2) throw new HttpError(409, 'ROOM_FULL');
    const claimed = await claimOnce(ref(r.id), [o.key]);
    if (!claimed.ok) throw new HttpError(409, 'ALREADY_IN_ROOM', { occupied: claimed.conflict });
    try {
      r.seats.push(seat(o));
      r.until = Date.now() + WAIT;
      await persistRoom(r, legacy);
    } catch (err) {
      await releaseOccupancy(ref(r.id), [o.key]).catch(() => {});
      throw err;
    }
    await removeQueueEntries([o.key]);
    return r.id;
  });
}

export async function presence(id: string, key: string, connected: boolean) {
  return withKeyLock('chain:room:' + id, async () => {
    const loaded = await loadRoom(id);
    if (!loaded) return;
    const { room: r, legacy } = loaded;
    const s = r.seats.find((s) => s.key === key);
    if (!s) return;
    const actuallyOnline = (await online(id)).has(key);
    if (connected !== actuallyOnline) return;
    if (connected && s.away === null) return;
    if (!connected) {
      s.ready = false;
      s.vote = false;
    }
    s.away = connected ? null : Date.now() + GRACE;
    await persistRoom(r, legacy);
  });
}

async function deal(r: Room) {
  const previous = r.gameId ? await gameState(db, r.gameId, null) : null;
  r.gameId = await createGame(db, r.scene, r.seats, r.id, previous ?? undefined);
  const state = await gameState(db, r.gameId, null);
  r.round = randomUUID();
  r.phase = 'playing';
  r.until = state.deadline;
  for (const s of r.seats) {
    s.vote = false;
    s.ready = false;
  }
}

export const actionSchema = z
  .object({
    id: z.uuid(),
    round: z.uuid(),
    action: z.enum(['start', 'ready', 'leave', 'vote', 'guess']),
    wanted: z.boolean().optional(),
    gameId: z.uuid().optional(),
    guess: guessSchema.optional(),
  })
  .strict();

export async function act(o: Owner, a: z.infer<typeof actionSchema>, includeView = false) {
  return withKeyLock('chain:room:' + a.id, async () => {
    const loaded = await loadRoom(a.id);
    if (!loaded) throw missing();
    const { room: r, legacy } = loaded;
    const s = r.seats.find((s) => s.key === o.key);
    if (!s) throw missing();
    const now = Date.now();
    if (r.phase !== 'playing' && r.until <= now) throw stale();
    if (r.round !== a.round) throw stale();
    if (a.action === 'guess') {
      if (!r.gameId || a.gameId !== r.gameId || !a.guess) throw stale();
      const g = await gameState(db, r.gameId, o.key, a.guess);
      const lostLife = g.maxLives !== null && (g.feedback === 'wrong' || g.feedback === 'repeat');
      if (r.phase === 'playing' && (g.finished || g.feedback === 'correct' || lostLife)) {
        if (g.finished) r.phase = 'finished';
        r.until = g.finished ? Date.now() + RESULT : g.deadline;
        await persistRoom(r, legacy);
      }
      if (includeView && r.phase === 'playing' && r.until > Date.now()) {
        return { feedback: g.feedback, view: await roomSnapshot(r, o, { ...g, feedback: null }) };
      }
      return { feedback: g.feedback };
    }
    if (r.phase === 'playing' && r.gameId && roomDueAt(r) <= now) {
      const g = await gameState(db, r.gameId, null);
      if (g.finished) {
        r.phase = 'finished';
        r.until = now + RESULT;
      } else r.until = g.deadline;
    }
    if (a.action === 'leave') {
      if (r.phase === 'playing') throw new HttpError(409, 'CHAIN_CLOCK_RUNNING');
      await removeSeats(r, [o.key], legacy);
      return null;
    }
    const connected = await online(r.id);
    if (a.action === 'ready' && ['waiting', 'confirm'].includes(r.phase)) {
      s.ready = a.wanted === true;
      if (r.phase === 'waiting') r.until = Date.now() + WAIT;
      if (r.phase === 'confirm' && r.seats.every((p) => p.ready && connected.has(p.key))) {
        for (const p of r.seats) await assertRankedEligible({ ...p, userId: p.userId ?? null }, db);
        await deal(r);
      }
    } else if (
      a.action === 'start' &&
      r.phase === 'waiting' &&
      s === r.seats[0] &&
      r.seats.length === 2 &&
      r.seats[1].ready &&
      r.seats.every((p) => connected.has(p.key))
    )
      await deal(r);
    else if (a.action === 'vote' && r.phase === 'finished') {
      s.vote = a.wanted === true;
      if (r.seats.length === 2 && r.seats.every((p) => p.vote && connected.has(p.key))) {
        r.scene = 'friend';
        await deal(r);
      }
    } else throw stale();
    await persistRoom(r, legacy);
    return {};
  });
}

export async function view(id: string, o: Owner) {
  await checkDeadline(id);
  return withKeyLock('chain:room:' + id, async () => {
    const loaded = await loadRoom(id);
    if (!loaded) throw missing();
    const { room: r, legacy } = loaded;
    if (!r.seats.some((s) => s.key === o.key)) throw missing();
    const g = r.gameId ? await gameState(db, r.gameId, o.key) : null;
    if (g?.finished && r.phase === 'playing') {
      r.phase = 'finished';
      r.until = Date.now() + RESULT;
      await persistRoom(r, legacy);
    }
    return roomSnapshot(r, o, g);
  });
}

async function roomSnapshot(room: Room, owner: Owner, game: Awaited<ReturnType<typeof gameState>> | null) {
  const connected = await online(room.id);
  return {
    id: room.id,
    code: room.code,
    scene: room.scene,
    round: room.round,
    revision: room.revision,
    phase: room.phase,
    until: room.until,
    serverTime: Date.now(),
    game,
    seats: room.seats.map((seat) => ({
      me: seat.key === owner.key,
      name: seat.name,
      ready: seat.ready,
      vote: seat.vote,
      online: connected.has(seat.key),
    })),
  };
}

export async function cancelQueue(owner: string, ticket?: string) {
  await withKeyLock('chain:queue', async () => {
    const entry = await getQueueEntry(owner);
    if (entry && (!ticket || entry.ticket === ticket)) {
      await removeQueueEntries([owner]);
    }
  });
}

export async function queue(o: Owner, ticket: string, renew: boolean) {
  const occupied = await resolveOccupancy(o.key);
  if (occupied) {
    if (occupied.game === GAME) return { id: occupied.roomId };
    throw new HttpError(409, 'ALREADY_IN_ROOM', { occupied });
  }
  await assertRankedEligible({ ...o, userId: o.userId ?? null }, db);
  if (await getMatchmakingCooldown(o.key)) throw new HttpError(409, 'MATCHMAKING_COOLDOWN');
  return withKeyLock('chain:queue', async () => {
    await assertRankedEligible({ ...o, userId: o.userId ?? null }, db);
    if (await getMatchmakingCooldown(o.key)) throw new HttpError(409, 'MATCHMAKING_COOLDOWN');
    const now = Date.now();
    const old = await getQueueEntry(o.key, now);
    if (renew && old?.ticket !== ticket) throw stale();
    const entries = await listQueueEntries(now, 64);
    const peers = entries
      .filter((e) => e.owner !== o.key)
      .slice(0, 32)
      .map((e) => e.payload);
    const userIds = [...new Set(peers.map((p) => p.userId).filter((id): id is number => id != null))];
    const usersById = new Map(
      (userIds.length ? await db('users').whereIn('id', userIds) : []).map((u) => [Number(u.id), u]),
    );
    const invalidPeers: string[] = [];
    let matchedPeer: Owner | null = null;
    for (const peer of peers) {
      const user = peer.userId ? usersById.get(peer.userId) : null;
      if (
        !peer.userId ||
        !user ||
        user.banned_at ||
        !user.email ||
        !user.email_verified_at ||
        user.matchmaking_restricted ||
        (await lookupOccupancy(peer.key)) ||
        (await getMatchmakingCooldown(peer.key))
      ) {
        invalidPeers.push(peer.key);
        continue;
      }
      matchedPeer = peer;
      break;
    }
    if (invalidPeers.length) await removeQueueEntries(invalidPeers);
    if (matchedPeer) {
      const id = await insertRoom([matchedPeer, o], 'match', randomUUID());
      recordMatchWait(GAME, entries.find(entry => entry.owner === matchedPeer.key)?.joinedAt);
      getKernelIo()?.to(identityChannel(matchedPeer.key)).emit('room-kernel:found', { game: GAME, roomId: id });
      return { id };
    }
    await setQueueEntry({
      owner: o.key,
      joinedAt: old?.joinedAt ?? now,
      expiresAt: now + 15000,
      ticket,
      payload: o,
    });
    return { queued: true };
  });
}

export async function sweep() {
  const now = Date.now();
  await withKeyLock('chain:queue', () => listQueueEntries(now, 128));
  await db('chain_queue').where('expires_at', '<=', now).del();
  for (const id of await listDueChainRoomIds(now, 80)) {
    await checkDeadline(id);
  }
  for (const r of await db('chain_rooms')
    .where('due_at', '<=', now)
    .orderBy('due_at')
    .limit(80)
    .select('id')) {
    await checkDeadline(r.id);
  }
}
