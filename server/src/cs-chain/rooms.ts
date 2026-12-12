import { randomInt, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../db/knex';
import { HttpError } from '../middleware/common';
import { transaction, lockRow, onCommit, onRollback } from '../card-link/transaction';
import { claimOnce, lookupOccupancy, releaseOccupancy, resolveOccupancy } from '../rooms/kernel/occupancy';
import { onlineIdentities, watchScope } from '../rooms/kernel/presence';
import { requireRanked } from '../card-link/matchmaking';
import { getMatchmakingCooldown } from '../services/matchmakingCooldown';
import { getKernelIo } from '../rooms/kernel/registry';
import { identityChannel } from '../rooms/kernel/broadcast';
import { createGame, gameState, guessSchema, type Owner } from './games';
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
interface Seat extends Owner {
  ready: boolean;
  vote: boolean;
  away: number | null;
}
type Phase = 'waiting' | 'confirm' | 'playing' | 'finished';
interface Room {
  id: string;
  code: string | null;
  phase: Phase;
  scene: 'match' | 'friend';
  round: string;
  gameId: string | null;
  seats: Seat[];
  until: number;
  revision: number;
}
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
const due = (r: Room) =>
  Math.min(
    r.until,
    ...(r.phase === 'waiting' ? r.seats.flatMap((s) => (s.away === null ? [] : [s.away])) : []),
  );
async function save(k: Knex.Transaction, r: Room) {
  r.revision++;
  const nextDue = due(r);
  await k('chain_rooms')
    .where({ id: r.id })
    .update({ status: r.phase, due_at: nextDue, payload: JSON.stringify(r) });
  onCommit(k, () => {
    emitDeadline(r.id, nextDue);
    notify(r.id);
  });
}
async function claim(k: Knex.Transaction, id: string, keys: string[]) {
  const result = await claimOnce(ref(id), keys);
  if (!result.ok) throw new HttpError(409, 'ALREADY_IN_ROOM', { occupied: result.conflict });
  onRollback(k, () => releaseOccupancy(ref(id), keys));
}
async function remove(k: Knex.Transaction, r: Room, keys: string[]) {
  onCommit(k, () => releaseOccupancy(ref(r.id), keys));
  r.seats = r.seats.filter((s) => !keys.includes(s.key));
  if (r.seats.length && r.phase === 'waiting') await save(k, r);
  else {
    const rest = r.seats.map((s) => s.key);
    await k('chain_rooms').where({ id: r.id }).del();
    onCommit(k, async () => {
      emitDeadline(r.id, null);
      await releaseOccupancy(ref(r.id), rest);
      notify(r.id);
    });
  }
}
async function insertRoom(
  k: Knex.Transaction,
  owners: Owner[],
  scene: 'match' | 'friend',
  id: string,
  codeFactory = () => String(randomInt(100000)).padStart(5, '0'),
) {
  const r: Room = {
    id,
    code: null,
    phase: scene === 'friend' ? 'waiting' : 'confirm',
    scene,
    round: randomUUID(),
    gameId: null,
    seats: owners.map(seat),
    until: Date.now() + (scene === 'friend' ? WAIT : GRACE),
    revision: 0,
  };
  const nextDue = due(r);
  for (let i = 0; i < 50; i++) {
    r.code = scene === 'friend' ? codeFactory() : null;
    const saved = await k('chain_rooms')
      .insert({ id, code: r.code, status: r.phase, due_at: nextDue, payload: JSON.stringify(r) })
      .onConflict('code')
      .ignore()
      .returning('id');
    if (saved.length) {
      await claim(
        k,
        id,
        owners.map((o) => o.key),
      );
      await k('chain_queue')
        .whereIn(
          'owner',
          owners.map((o) => o.key),
        )
        .del();
      onCommit(k, () => emitDeadline(id, nextDue));
      return id;
    }
  }
  throw new HttpError(503, 'ROOM_ID_EXHAUSTED');
}
export async function createRoom(owner: Owner, id: string, codeFactory?: () => string) {
  await resolveOccupancy(owner.key);
  return transaction(async (k) => {
    const existing = await k('chain_rooms').where({ id }).first('payload');
    if (existing) {
      if (!(JSON.parse(existing.payload) as Room).seats.some((s) => s.key === owner.key)) throw missing();
      return id;
    }
    return insertRoom(k, [owner], 'friend', id, codeFactory);
  });
}
export async function describeRoom(id: string) {
  const row = await db('chain_rooms').where({ id }).first('status', 'code');
  return row ? { status: row.status, ...(row.code ? { code: row.code } : {}) } : null;
}
export async function isMember(id: string, key: string) {
  const row = await db('chain_rooms').where({ id }).first('payload');
  return !!row && (JSON.parse(row.payload) as Room).seats.some((s) => s.key === key);
}
async function room(k: Knex.Transaction, id: string): Promise<Room> {
  const row = await lockRow(k, 'chain_rooms', { id });
  if (!row) throw missing();
  return JSON.parse(row.payload);
}
export async function checkDeadline(id: string) {
  return transaction(async (k) => {
    const row = await lockRow(k, 'chain_rooms', { id });
    if (!row) return;
    const r: Room = JSON.parse(row.payload),
      now = Date.now();
    if (due(r) > now) return;
    if (r.phase === 'playing' && r.gameId) {
      const g = await gameState(k, r.gameId, null);
      if (g.finished) {
        r.phase = 'finished';
        r.until = now + RESULT;
      } else r.until = g.deadline;
      await save(k, r);
      return;
    }
    if (r.until <= now)
      await remove(
        k,
        r,
        r.seats.map((s) => s.key),
      );
    else {
      const connected = await online(id);
      const expired = r.seats.filter((s) => s.away !== null && s.away <= now);
      for (const s of expired) if (connected.has(s.key)) s.away = null;
      await remove(
        k,
        r,
        expired.filter((s) => !connected.has(s.key)).map((s) => s.key),
      );
    }
  });
}
export async function joinRoom(o: Owner, code: string) {
  if (!/^\d{5}$/.test(code)) throw new HttpError(400, 'VALIDATION_FAILED');
  await resolveOccupancy(o.key);
  const row = await db('chain_rooms').where({ code }).first('id');
  if (!row) throw missing();
  await checkDeadline(row.id);
  return transaction(async (k) => {
    const r = await room(k, row.id);
    if (r.seats.some((s) => s.key === o.key)) return r.id;
    if (r.phase !== 'waiting' || r.seats.length === 2) throw new HttpError(409, 'ROOM_FULL');
    await claim(k, r.id, [o.key]);
    await k('chain_queue').where({ owner: o.key }).del();
    r.seats.push(seat(o));
    r.until = Date.now() + WAIT;
    await save(k, r);
    return r.id;
  });
}
export async function presence(id: string, key: string, connected: boolean) {
  return transaction(async (k) => {
    const row = await lockRow(k, 'chain_rooms', { id });
    if (!row) return;
    const r: Room = JSON.parse(row.payload);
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
    await save(k, r);
  });
}
async function deal(k: Knex.Transaction, r: Room) {
  const previous = r.gameId ? await gameState(k, r.gameId, null) : null;
  r.gameId = await createGame(k, r.scene, r.seats, r.id, previous ?? undefined);
  const state = await gameState(k, r.gameId, null);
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
export async function act(o: Owner, a: z.infer<typeof actionSchema>) {
  return transaction(async (k) => {
    const r = await room(k, a.id),
      s = r.seats.find((s) => s.key === o.key);
    if (!s) throw missing();
    const now = Date.now();
    if (r.phase !== 'playing' && r.until <= now) throw stale();
    if (r.round !== a.round) throw stale();
    if (a.action === 'guess') {
      if (!r.gameId || a.gameId !== r.gameId || !a.guess) throw stale();
      const g = await gameState(k, r.gameId, o.key, a.guess);
      const lostLife = g.maxLives !== null && (g.feedback === 'wrong' || g.feedback === 'repeat');
      if (r.phase === 'playing' && (g.finished || g.feedback === 'correct' || lostLife)) {
        if (g.finished) r.phase = 'finished';
        r.until = g.finished ? Date.now() + RESULT : g.deadline;
        await save(k, r);
      }
      return { feedback: g.feedback };
    }
    if (r.phase === 'playing' && r.gameId && due(r) <= now) {
      const g = await gameState(k, r.gameId, null);
      if (g.finished) {
        r.phase = 'finished';
        r.until = now + RESULT;
      } else r.until = g.deadline;
    }
    if (a.action === 'leave') {
      if (r.phase === 'playing') throw new HttpError(409, 'CHAIN_CLOCK_RUNNING');
      await remove(k, r, [o.key]);
      return null;
    }
    const connected = await online(r.id);
    if (a.action === 'ready' && ['waiting', 'confirm'].includes(r.phase)) {
      s.ready = a.wanted === true;
      if (r.phase === 'waiting') r.until = Date.now() + WAIT;
      if (r.phase === 'confirm' && r.seats.every((p) => p.ready && connected.has(p.key))) {
        for (const p of r.seats) await requireRanked({ ...p, userId: p.userId ?? null }, k);
        await deal(k, r);
      }
    } else if (
      a.action === 'start' &&
      r.phase === 'waiting' &&
      s === r.seats[0] &&
      r.seats.length === 2 &&
      r.seats[1].ready &&
      r.seats.every((p) => connected.has(p.key))
    )
      await deal(k, r);
    else if (a.action === 'vote' && r.phase === 'finished') {
      s.vote = a.wanted === true;
      if (r.seats.length === 2 && r.seats.every((p) => p.vote && connected.has(p.key))) {
        r.scene = 'friend';
        await deal(k, r);
      }
    } else throw stale();
    await save(k, r);
    return {};
  });
}
export async function view(id: string, o: Owner) {
  await checkDeadline(id);
  return transaction(async (k) => {
    const r = await room(k, id);
    if (!r.seats.some((s) => s.key === o.key)) throw missing();
    const g = r.gameId ? await gameState(k, r.gameId, o.key) : null;
    if (g?.finished && r.phase === 'playing') {
      r.phase = 'finished';
      r.until = Date.now() + RESULT;
      await save(k, r);
    }
    const connected = await online(id);
    return {
      id,
      code: r.code,
      scene: r.scene,
      round: r.round,
      revision: r.revision,
      phase: r.phase,
      until: r.until,
      serverTime: Date.now(),
      game: g,
      seats: r.seats.map((s) => ({
        me: s.key === o.key,
        name: s.name,
        ready: s.ready,
        vote: s.vote,
        online: connected.has(s.key),
      })),
    };
  });
}
// Dedicated matchmaking lock (separate from chain_catalog) so 2 instances never double-pair.
const CHAIN_QUEUE_LOCK_ID = 84729101;
async function lockChainQueue(k: Knex.Transaction) {
  if (k.client.config.client === 'pg') {
    await k.raw('SELECT pg_advisory_xact_lock(?)', [CHAIN_QUEUE_LOCK_ID]);
  }
}
export async function cancelQueue(owner: string, ticket?: string) {
  await transaction(async (k) => {
    await lockChainQueue(k);
    const entry = k('chain_queue').where({ owner });
    if (ticket) entry.where({ ticket });
    await entry.del();
  });
}
export async function queue(o: Owner, ticket: string, renew: boolean) {
  const occupied = await resolveOccupancy(o.key);
  if (occupied) {
    if (occupied.game === GAME) return { id: occupied.roomId };
    throw new HttpError(409, 'ALREADY_IN_ROOM', { occupied });
  }
  await requireRanked({ ...o, userId: o.userId ?? null }, db);
  if (await getMatchmakingCooldown(o.key)) throw new HttpError(409, 'MATCHMAKING_COOLDOWN');
  return transaction(async (k) => {
    await lockChainQueue(k);
    await requireRanked({ ...o, userId: o.userId ?? null }, k);
    if (await getMatchmakingCooldown(o.key)) throw new HttpError(409, 'MATCHMAKING_COOLDOWN');
    const now = Date.now();
    await k('chain_queue').where('expires_at', '<=', now).delete();
    const old = await k('chain_queue').where({ owner: o.key }).first();
    if (renew && old?.ticket !== ticket) throw stale();
    const group = await k('chain_queue')
      .whereNot('owner', o.key)
      .orderBy('joined_at')
      .orderBy('owner')
      .limit(32);
    const peers = group.map((row) => JSON.parse(row.payload) as Owner);
    const userIds = [...new Set(peers.map((p) => p.userId).filter((id): id is number => id != null))];
    const usersById = new Map(
      (userIds.length ? await k('users').whereIn('id', userIds) : []).map((u) => [Number(u.id), u]),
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
    if (invalidPeers.length) await k('chain_queue').whereIn('owner', invalidPeers).del();
    if (matchedPeer) {
      const id = await insertRoom(k, [matchedPeer, o], 'match', randomUUID());
      onCommit(k, () =>
        getKernelIo()?.to(identityChannel(matchedPeer!.key)).emit('room-kernel:found', { game: GAME, roomId: id }),
      );
      return { id };
    }
    await k('chain_queue')
      .insert({
        owner: o.key,
        joined_at: old?.joined_at ?? now,
        expires_at: now + 15000,
        ticket,
        payload: JSON.stringify(o),
      })
      .onConflict('owner')
      .merge(['expires_at', 'ticket', 'payload']);
    return { queued: true };
  });
}
export async function sweep() {
  await db('chain_queue').where('expires_at', '<=', Date.now()).del();
  for (const r of await db('chain_rooms')
    .where('due_at', '<=', Date.now())
    .orderBy('due_at')
    .limit(80)
    .select('id'))
    await checkDeadline(r.id);
}
