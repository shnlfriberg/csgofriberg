import { randomUUID } from 'node:crypto';
import { upgradeRoomCode } from './roomCodes';
import { randomRoomCode, ROOM_CODE_PATTERN } from '../rooms/kernel/codes';
import type { Knex } from 'knex';
import { db } from '../db/knex';
import { HttpError } from '../middleware/common';
import { transaction, lockRow, onCommit, onRollback } from '../card-link/transaction';
import { claimOnce, resolveOccupancy, releaseOccupancy } from '../rooms/kernel/occupancy';
import { onlineIdentities, watchScope } from '../rooms/kernel/presence';
import { kernelKey, kernelRedis } from '../rooms/kernel/state';
import { requireNewGames } from './features';
import { newDeck } from './catalog';
import { gameRow, gameView, submitIn, type Owner } from './games';
import { invalidateTimelineSummary } from './stats';
import type { Deck, HandSize, Mode } from './rules';
import { newSeries, scoreRound, type BestOf, type Side, type Series } from './series';

const game = 'timeline-sort' as const;
interface Seat extends Owner {
  gameId: string | null;
  vote: boolean;
  left: boolean;
  ready: boolean;
  draft?: { revision: number; order: string[] };
}
interface Room {
  id: string;
  code: string;
  mode: Mode;
  hand?: HandSize;
  series?: Series;
  phase: 'waiting' | 'playing' | 'finished' | 'closed';
  round: string;
  revision: number;
  deadline: number;
  seats: Seat[];
}
const ref = (id: string) => ({ game, roomId: id });
const member = (o: Owner): Seat => ({ ...o, gameId: null, vote: false, left: false, ready: false });
const live = (r: Room) => r.seats.filter((s) => !s.left);
const online = async (id: string) => (await onlineIdentities([watchScope(game, id)]))[0];
const draftKey = (roomId: string, gameId: string) => kernelKey(`timeline:draft:${roomId}:${gameId}`);
async function readDraft(roomId: string, gameId: string): Promise<{ revision: number; order: string[] } | undefined> {
  const client = kernelRedis();
  if (!client) return undefined;
  const raw = await client.get(draftKey(roomId, gameId));
  return raw ? (JSON.parse(raw) as { revision: number; order: string[] }) : undefined;
}
async function writeDraft(roomId: string, gameId: string, draft: { revision: number; order: string[] }, deadline: number) {
  const client = kernelRedis();
  if (!client) return false;
  const ttl = Math.max(60, Math.ceil((deadline - Date.now()) / 1000) + 60);
  await client.set(draftKey(roomId, gameId), JSON.stringify(draft), { EX: ttl });
  return true;
}
async function clearDrafts(roomId: string, gameIds: string[]) {
  const client = kernelRedis();
  if (!client || !gameIds.length) return;
  await client.del(gameIds.map((gid) => draftKey(roomId, gid)));
}
interface DraftContextCacheEntry {
  roomId: string;
  ownerKey: string;
  gameId: string;
  deckKeys: string[];
  validCardKeys: Set<string>;
  deadline: number;
  initialDraft?: { revision: number; order: string[] };
  expiresAt: number;
}
const DRAFT_CACHE_MAX = 256;
const DRAFT_CACHE_TTL_MS = 10_000;
const draftContextCache = new Map<string, DraftContextCacheEntry>();
const draftCacheKey = (roomId: string, round: string, ownerKey: string) => `${roomId}:${round}:${ownerKey}`;
function getDraftContext(roomId: string, round: string, ownerKey: string, now: number): DraftContextCacheEntry | undefined {
  const key = draftCacheKey(roomId, round, ownerKey);
  const entry = draftContextCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now || entry.deadline <= now) {
    draftContextCache.delete(key);
    return undefined;
  }
  draftContextCache.delete(key);
  draftContextCache.set(key, entry);
  return entry;
}
function setDraftContext(roomId: string, round: string, ownerKey: string, entry: DraftContextCacheEntry) {
  const key = draftCacheKey(roomId, round, ownerKey);
  draftContextCache.delete(key);
  draftContextCache.set(key, entry);
  while (draftContextCache.size > DRAFT_CACHE_MAX) {
    draftContextCache.delete(draftContextCache.keys().next().value!);
  }
}
function invalidateDraftContext(roomId: string, ownerKey?: string) {
  for (const [key, entry] of draftContextCache) {
    if (entry.roomId !== roomId) continue;
    if (ownerKey && entry.ownerKey !== ownerKey) continue;
    draftContextCache.delete(key);
  }
}
const unavailable = () => new HttpError(409, 'STALE_ROUND');
async function claim(trx: Knex.Transaction, id: string, key: string) {
  const result = await claimOnce(ref(id), [key]);
  if (!result.ok) throw new HttpError(409, 'ALREADY_IN_ROOM', { occupied: result.conflict });
  onRollback(trx, () => releaseOccupancy(ref(id), [key]));
}
async function save(trx: Knex.Transaction, r: Room) {
  r.revision++;
  await trx('timeline_rooms')
    .where({ id: r.id })
    .update({ status: r.phase, deadline: r.deadline, payload: JSON.stringify(r) });
}
async function saveSeriesResult(trx: Knex.Transaction, r: Room) {
  if (!r.series?.roundResult) return;
  const names = r.seats.map((s) => s.name);
  for (const [side, s] of r.seats.entries()) {
    if (s.gameId) await trx('timeline_games').where({ id: s.gameId }).update({
      series_result: JSON.stringify({ ...r.series, names, side }),
    });
  }
}
async function finish(trx: Knex.Transaction, r: Room, forfeited?: Side) {
  const ids = r.seats.map((s) => s.gameId).filter((v): v is string => !!v);
  await trx('timeline_games').whereIn('id', ids).where({ status: 'sealed' }).update({ status: 'finished' });
  if (forfeited !== undefined) {
    await trx('timeline_games').where({ id: r.seats[1 - forfeited].gameId, status: 'playing' })
      .update({ status: 'cancelled', finished_at: Date.now() });
  }
  r.phase = 'finished';
  r.deadline = Date.now() + 15 * 60000;
  onCommit(trx, () => {
    invalidateDraftContext(r.id);
    return Promise.all(
      r.seats.map((s) => invalidateTimelineSummary(s.key, r.mode, r.hand ?? (r.mode === 'hard' ? 7 : 5), 'friend')),
    );
  });
  if (r.series) {
    if (forfeited !== undefined) {
      r.series.roundResult = { outcome: 'interrupted', winner: null };
    } else {
      const scores = await trx('timeline_games').whereIn('id', ids).select('id', 'score');
      const byId = new Map(scores.map((row) => [row.id, row.score]));
      const a = byId.get(r.seats[0].gameId), b = byId.get(r.seats[1].gameId);
      if (typeof a !== 'number' || typeof b !== 'number') throw new Error('Missing settled timeline score');
      scoreRound(r.series, a, b);
    }
    await saveSeriesResult(trx, r);
  }
}
async function close(trx: Knex.Transaction, r: Room) {
  r.phase = 'closed';
  const keys = live(r).map((s) => s.key);
  onCommit(trx, () => {
    invalidateDraftContext(r.id);
    return releaseOccupancy(ref(r.id), keys);
  });
}
async function expire(trx: Knex.Transaction, r: Room) {
  if (r.phase === 'closed' || r.deadline > Date.now()) return;
  if (r.phase === 'playing') {
    const pending = await trx('timeline_games').where({ room_id: r.id, status: 'playing' })
      .whereIn('id', live(r).flatMap((s) => s.gameId ? [s.gameId] : [])).select('id', 'deck');
    for (const row of pending) {
      const seat = r.seats.find((s) => s.gameId === row.id)!;
      const draft = (await readDraft(r.id, row.id)) ?? seat.draft;
      const order = draft?.order ?? (JSON.parse(row.deck) as Deck).cards.map((c) => c.key);
      await submitIn(trx, row.id, seat, 'friend', { order, requestId: randomUUID() }, true);
    }
    await finish(trx, r);
  }
  else {
    if (r.phase === 'finished' && r.series?.status === 'active') {
      r.series.status = 'expired';
      await saveSeriesResult(trx, r);
    }
    await close(trx, r);
  }
  await save(trx, r);
}
// Commit deadline transitions independently of a subsequent rejected command.
async function withRoom<T>(id: string, action: (trx: Knex.Transaction, r: Room) => Promise<T>): Promise<T> {
  for (;;) {
    const result = await transaction(async trx => {
      const row = await lockRow(trx, 'timeline_rooms', { id });
      if (!row) throw new HttpError(404, 'GAME_NOT_FOUND');
      const room: Room = JSON.parse(row.payload);
      // A retiring instance can still create rooms during a rolling update.
      await upgradeRoomCode(trx, row, room);
      if (room.phase !== 'closed' && room.deadline <= Date.now()) {
        await expire(trx, room);
        return { transitioned: true } as const;
      }
      return { value: await action(trx, room) } as const;
    });
    if (!('transitioned' in result)) return result.value;
  }
}
async function deal(trx: Knex.Transaction, r: Room) {
  await requireNewGames(trx);
  r.hand ??= r.mode === 'hard' ? 7 : 5;
  const deck = await newDeck(trx, r.mode, undefined, r.hand);
  r.round = randomUUID();
  r.series ??= newSeries(1);
  r.series.number++;
  r.series.roundResult = null;
  r.phase = 'playing';
  r.deadline = Date.now() + 180000;
  r.seats = live(r);
  const oldIds = r.seats.map((s) => s.gameId).filter((v): v is string => !!v);
  onCommit(trx, () => {
    invalidateDraftContext(r.id);
    if (oldIds.length) return clearDrafts(r.id, oldIds);
  });
  for (const s of r.seats) {
    const row = gameRow(s, r.mode, 'friend', deck, null, null, r.id);
    s.gameId = row.id;
    delete s.draft;
    s.vote = false;
    s.ready = false;
    await trx('timeline_games').insert(row);
  }
}
async function maybeRematch(trx: Knex.Transaction, r: Room, connected: Set<string>) {
  const active = live(r).filter((s) => connected.has(s.key));
  if (active.length !== 2 || !active.every((s) => s.vote)) return false;
  if (r.series?.status === 'forfeit') return false;
  if (r.series?.status === 'won') r.series = newSeries(r.series.bestOf);
  const offline = live(r).filter((s) => !connected.has(s.key));
  for (const s of offline) s.left = true;
  onCommit(trx, () =>
    releaseOccupancy(
      ref(r.id),
      offline.map((s) => s.key),
    ),
  );
  await deal(trx, r);
  return true;
}
export async function createRoom(owner: Owner, mode: Mode, id: string, hand: HandSize = 5, format: BestOf = 1) {
  await resolveOccupancy(owner.key);
  return transaction(async (trx) => {
    const existing = await trx('timeline_rooms').where({ id }).first();
    if (existing) {
      const r: Room = JSON.parse(existing.payload);
      if (!r.seats.some((s) => s.key === owner.key && !s.left)) throw unavailable();
      return id;
    }
    await requireNewGames(trx);
    const r: Room = {
      id,
      mode,
      hand,
      series: newSeries(format),
      phase: 'waiting',
      round: randomUUID(),
      revision: 1,
      deadline: Date.now() + 15 * 60000,
      code: randomRoomCode(),
      seats: [member(owner)],
    };
    // Reserve the invite in SQL: two processes may pick the same short code.
    for (let attempt = 0; ; attempt++) {
      const inserted = await trx('timeline_rooms').insert({
        id, code: r.code, status: r.phase, deadline: r.deadline, payload: JSON.stringify(r),
      }).onConflict('code').ignore().returning('id');
      if (inserted.length) break;
      if (attempt >= 49) throw new HttpError(503, 'ROOM_ID_EXHAUSTED');
      r.code = randomRoomCode();
    }
    await claim(trx, id, owner.key);
    return id;
  });
}
export async function joinRoom(owner: Owner, input: string) {
  const code = input.trim().toUpperCase();
  if (!ROOM_CODE_PATTERN.test(code)) throw new HttpError(400, 'VALIDATION_FAILED');
  await resolveOccupancy(owner.key);
  const row = await db('timeline_rooms').where({ code }).first('id');
  if (!row) throw new HttpError(404, 'GAME_NOT_FOUND');
  return withRoom(row.id, async (trx, r) => {
    if (r.phase === 'closed') throw new HttpError(404, 'GAME_NOT_FOUND');
    if (live(r).some((s) => s.key === owner.key)) return r.id;
    if (r.phase !== 'waiting') throw new HttpError(409, 'ROOM_STARTED');
    if (live(r).length >= 2) throw new HttpError(409, 'ROOM_FULL');
    await claim(trx, r.id, owner.key);
    r.seats = [...live(r), member(owner)];
    await save(trx, r);
    return r.id;
  });
}
export async function roomMember(id: string, key: string) {
  const row = await db('timeline_rooms').where({ id }).whereNot({ status: 'closed' }).first('payload', 'deadline');
  if (row && Number(row.deadline) <= Date.now()) return withRoom(id, async (_trx, room) =>
    room.phase !== 'closed' && live(room).some(s => s.key === key));
  return !!row && live(JSON.parse(row.payload)).some((s) => s.key === key);
}
export async function roomView(id: string, owner: Owner) {
  const row = await db('timeline_rooms').where({ id }).first('id', 'code', 'status', 'deadline', 'payload');
  if (!row) throw new HttpError(404, 'GAME_NOT_FOUND');
  let r: Room = JSON.parse(row.payload);
  if (r.phase === 'closed') throw new HttpError(404, 'GAME_NOT_FOUND');
  if (r.deadline <= Date.now() || !ROOM_CODE_PATTERN.test(row.code) || r.code !== row.code) {
    r = await withRoom(id, async (_trx, room) => room);
  }
  const me = live(r).find((s) => s.key === owner.key);
  if (!me || r.phase === 'closed') throw new HttpError(404, 'GAME_NOT_FOUND');
  const connected = await online(id);
  const oppIds = r.seats.map((s) => s.gameId).filter((gid): gid is string => !!gid && gid !== me.gameId);
  const [mine, oppRows, redisDraft] = await Promise.all([
    me.gameId ? db('timeline_games').where({ id: me.gameId }).first() : Promise.resolve(undefined),
    oppIds.length
      ? db('timeline_games')
          .whereIn('id', oppIds)
          .select('id', 'status', 'score', db.raw('CASE WHEN answer IS NOT NULL THEN 1 ELSE 0 END AS answered'))
      : Promise.resolve([]),
    me.gameId && r.phase === 'playing' ? readDraft(id, me.gameId) : Promise.resolve(undefined),
  ]);
  const oppById = new Map(oppRows.map((g) => [g.id, g]));
  if (r.phase !== 'playing') invalidateDraftContext(id);
  else if (mine && mine.status !== 'playing') invalidateDraftContext(id, owner.key);
  return {
    id,
    code: r.code,
    round: r.round,
    revision: r.revision,
    deadline: r.deadline,
    serverTime: Date.now(),
    mode: r.mode,
    hand: r.hand ?? (r.mode === 'hard' ? 7 : 5),
    phase: r.phase,
    series: r.series,
    host: live(r)[0]?.key === owner.key,
    players: r.seats.map((s) => {
      if (s.gameId && s.gameId === me.gameId) {
        return {
          name: s.name,
          me: true,
          left: s.left,
          ready: s.ready,
          vote: s.vote,
          online: connected.has(s.key),
          submitted: !!mine?.answer,
          score: r.phase === 'finished' ? (mine?.score ?? null) : null,
        };
      }
      const opp = s.gameId ? oppById.get(s.gameId) : undefined;
      return {
        name: s.name,
        me: s.key === owner.key,
        left: s.left,
        ready: s.ready,
        vote: s.vote,
        online: connected.has(s.key),
        submitted: Boolean(opp?.answered),
        score: r.phase === 'finished' ? (opp?.score ?? null) : null,
      };
    }),
    game: mine ? {
      ...gameView(mine),
      ...(mine.status === 'playing' ? {
        draft: redisDraft ?? me.draft ?? { revision: 0, order: (JSON.parse(mine.deck) as Deck).cards.map((c) => c.key) },
      } : {}),
    } : null,
  };
}
export async function saveDraft(owner: Owner, a: { id: string; round: string; gameId: string; revision: number; order: string[] }) {
  if (kernelRedis()) {
    const now = Date.now();
    let ctx = getDraftContext(a.id, a.round, owner.key, now);
    if (ctx && ctx.gameId !== a.gameId) ctx = undefined;
    if (!ctx) {
      const row = await db('timeline_rooms').where({ id: a.id }).first('payload');
      if (!row) throw new HttpError(404, 'GAME_NOT_FOUND');
      const r: Room = JSON.parse(row.payload);
      const me = live(r).find((s) => s.key === owner.key);
      if (!me) throw new HttpError(404, 'GAME_NOT_FOUND');
      if (r.round !== a.round || a.gameId !== me.gameId || r.phase !== 'playing' || r.deadline <= now) {
        return { closed: true } as const;
      }
      const gameRowData = await db('timeline_games').where({ id: a.gameId, status: 'playing' }).first('deck');
      if (!gameRowData) return { closed: true } as const;
      const deckKeys = (JSON.parse(gameRowData.deck) as Deck).cards.map((c) => c.key);
      const validCardKeys = new Set(deckKeys);
      ctx = {
        roomId: a.id,
        ownerKey: owner.key,
        gameId: a.gameId,
        deckKeys,
        validCardKeys,
        deadline: r.deadline,
        initialDraft: me.draft,
        expiresAt: now + DRAFT_CACHE_TTL_MS,
      };
      setDraftContext(a.id, a.round, owner.key, ctx);
    }
    const { validCardKeys, deckKeys, deadline, initialDraft } = ctx;
    if (a.order.length !== validCardKeys.size || new Set(a.order).size !== validCardKeys.size || !a.order.every((key) => validCardKeys.has(key))) {
      throw new HttpError(400, 'VALIDATION_FAILED');
    }
    const current = (await readDraft(a.id, a.gameId)) ?? initialDraft ?? { revision: 0, order: deckKeys };
    if (a.revision !== current.revision || a.order.every((key, i) => key === current.order[i])) return current;
    const next = { revision: current.revision + 1, order: a.order };
    await writeDraft(a.id, a.gameId, next, deadline);
    return next;
  }
  return withRoom(a.id, async (trx, r) => {
    const me = live(r).find((s) => s.key === owner.key);
    if (!me) throw new HttpError(404, 'GAME_NOT_FOUND');
    if (r.round !== a.round || a.gameId !== me.gameId || r.phase !== 'playing') return { closed: true } as const;
    const game = await trx('timeline_games').where({ id: a.gameId, status: 'playing' }).first('deck');
    if (!game) return { closed: true } as const;
    const current = me.draft ?? { revision: 0, order: (JSON.parse(game.deck) as Deck).cards.map((c) => c.key) };
    const cards = new Set(current.order);
    if (a.order.length !== cards.size || new Set(a.order).size !== cards.size || !a.order.every((key) => cards.has(key)))
      throw new HttpError(400, 'VALIDATION_FAILED');
    if (a.revision !== current.revision || a.order.every((key, i) => key === current.order[i])) return current;
    me.draft = { revision: current.revision + 1, order: a.order };
    await save(trx, r);
    return me.draft;
  });
}
export interface RoomAction {
  id: string;
  round: string;
  action: 'ready' | 'start' | 'leave' | 'submit' | 'vote';
  wanted?: boolean;
  gameId?: string;
  order?: string[];
  requestId?: string;
}
export async function actRoom(owner: Owner, a: RoomAction) {
  const connected =
    a.action === 'start' || a.action === 'vote' || a.action === 'leave'
      ? await online(a.id)
      : new Set<string>();
  await withRoom(a.id, async (trx, r) => {
    const me = live(r).find((s) => s.key === owner.key);
    if (!me || r.phase === 'closed') throw new HttpError(404, 'GAME_NOT_FOUND');
    if (a.round !== r.round) throw unavailable();
    if (a.action === 'leave') {
      me.left = true;
      if (me.gameId) {
        await trx('timeline_games')
          .where({ id: me.gameId, status: 'playing' })
          .update({ status: 'abandoned', finished_at: Date.now() });
        onCommit(trx, () => invalidateTimelineSummary(owner.key, r.mode, r.hand ?? (r.mode === 'hard' ? 7 : 5), 'friend'));
      }
      onCommit(trx, () => {
        invalidateDraftContext(r.id, owner.key);
        return releaseOccupancy(ref(r.id), [owner.key]);
      });
      if (r.series?.status === 'active' && r.series.number > 0) {
        const side = r.seats.indexOf(me) as Side;
        r.series.status = 'forfeit';
        r.series.winner = side === 0 ? 1 : 0;
        if (r.phase === 'playing') await finish(trx, r, side);
        else await saveSeriesResult(trx, r);
      }
    } else if (a.action === 'ready' && r.phase === 'waiting') me.ready = a.wanted === true;
    else if (a.action === 'start' && r.phase === 'waiting') {
      const seats = live(r);
      if (
        seats[0] !== me ||
        seats.length !== 2 ||
        !seats.every((s) => connected.has(s.key) && (s === me || s.ready))
      )
        throw unavailable();
      await deal(trx, r);
    } else if (
      a.action === 'submit' &&
      (r.phase === 'playing' || r.phase === 'finished') &&
      a.gameId &&
      a.gameId === me.gameId
    ) {
      await submitIn(trx, a.gameId, owner, 'friend', { order: a.order, requestId: a.requestId });
      onCommit(trx, () => invalidateDraftContext(r.id, owner.key));
    } else if (a.action === 'vote' && r.phase === 'finished') me.vote = a.wanted === true;
    else throw unavailable();
    if (r.phase === 'playing') {
      const pending = await trx('timeline_games')
        .whereIn(
          'id',
          live(r).flatMap((s) => (s.gameId ? [s.gameId] : [])),
        )
        .where({ status: 'playing' })
        .first('id');
      if (!pending) await finish(trx, r);
    }
    if (!live(r).length) await close(trx, r);
    else if (r.phase === 'finished' && a.action !== 'submit')
      await maybeRematch(trx, r, connected);
    await save(trx, r);
  });
}
export async function presenceChanged(id: string, key: string, isOnline: boolean) {
  const connected = await online(id);
  await withRoom(id, async (trx, r) => {
    const s = live(r).find((seat) => seat.key === key);
    if (!s || r.phase === 'closed') return;
    if (!isOnline && !connected.has(key)) {
      s.vote = false;
      s.ready = false;
    }
    if (r.phase === 'finished') await maybeRematch(trx, r, connected);
    await save(trx, r);
  });
}
export async function expireRooms(notify: (id: string) => void) {
  const rows = await db('timeline_rooms')
    .whereIn('status', ['waiting', 'playing', 'finished'])
    .where('deadline', '<=', Date.now())
    .orderBy('deadline')
    .limit(64)
    .select('id');
  for (const { id } of rows) {
    await checkRoomDeadline(id);
    notify(id);
  }
}
export async function purgeClosedRooms() {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  await db('timeline_rooms')
    .whereIn('id', db('timeline_rooms').where({ status: 'closed' }).where('deadline', '<=', cutoff).limit(100).select('id'))
    .delete();
}
export async function checkRoomDeadline(id: string) {
  await withRoom(id, async () => {});
}
