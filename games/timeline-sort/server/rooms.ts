import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../../../server/src/db/knex';
import { HttpError } from '../../../server/src/middleware/common';
import { transaction, lockRow, onCommit, onRollback } from '../../../server/src/db/transaction';
import { randomRoomCode, ROOM_CODE_PATTERN } from '../../../server/src/rooms/kernel/codes';
import { claimOnce, resolveOccupancy, releaseOccupancy } from '../../../server/src/rooms/kernel/occupancy';
import { onlineIdentities, watchScope } from '../../../server/src/rooms/kernel/presence';
import { kernelRedis } from '../../../server/src/rooms/kernel/state';
import { withKeyLock } from '../../../server/src/services/keyLock';
import { recordCareer } from './career';
import { newDeck } from './catalog';
import { requireNewGames } from './features';
import { gameRow, gameView, submitIn, type Owner } from './games';
import { upgradeRoomCode } from './roomCodes';
import {
  clearTimelineRoomDrafts,
  deleteTimelineRoom,
  findTimelineRoomIdByCode,
  listDueTimelineRoomIds,
  readTimelineRoom,
  readTimelineRoomDraft,
  releaseTimelineRoomCode,
  reserveTimelineRoomCode,
  saveTimelineRoom,
  writeTimelineRoomDraft,
  type ActiveFriendGame,
  type TimelineRoomRecord,
  type TimelineSeat,
} from './roomStore';
import { grade, submission, type Deck, type HandSize, type Mode } from './rules';
import { newSeries, scoreRound, type BestOf, type Side, type Series } from './series';
import { invalidateTimelineSummary } from './stats';

const game = 'timeline-sort' as const;
const WAIT_MS = 15 * 60_000;
const ROUND_MS = 180_000;

type Seat = TimelineSeat;
type Room = TimelineRoomRecord;

const ref = (id: string) => ({ game, roomId: id });
const member = (o: Owner): Seat => ({ ...o, gameId: null, vote: false, left: false, ready: false });
const live = (r: Room) => r.seats.filter((s) => !s.left);
const online = async (id: string) => (await onlineIdentities([watchScope(game, id)]))[0];
const unavailable = () => new HttpError(409, 'STALE_ROUND');

async function withRoomLock<T>(id: string, action: () => Promise<T>): Promise<T> {
  const lockKey = 'timeline:room:' + id;
  for (let attempt = 0; ; attempt++) {
    try {
      return await withKeyLock(lockKey, action);
    } catch (error) {
      if (!(error instanceof Error && error.message === 'RESOURCE_BUSY') || attempt >= 6) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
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

function getDraftContext(
  roomId: string,
  round: string,
  ownerKey: string,
  now: number,
): DraftContextCacheEntry | undefined {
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

function activeFriendGameToRow(g: ActiveFriendGame) {
  return {
    id: g.id,
    mode: g.mode,
    scene: 'friend' as const,
    day: null,
    status: g.status,
    series_result: g.seriesResult,
    answer: g.answer ? JSON.stringify(g.answer) : null,
    score: g.score,
    pairs: g.pairs,
  };
}

function settledFriendGameRow(r: Room, g: ActiveFriendGame) {
  return {
    id: g.id,
    owner: g.owner,
    user_id: g.userId,
    display_name: g.displayName,
    mode: g.mode,
    scene: 'friend' as const,
    slot: null,
    day: null,
    room_id: r.id,
    status: g.status,
    deck: JSON.stringify(g.deck),
    answer: g.answer ? JSON.stringify(g.answer) : null,
    series_result: g.seriesResult,
    score: g.score,
    pairs: g.pairs,
    size: g.size,
    created_at: g.createdAt,
    finished_at: g.finishedAt,
    expires_at: null,
    solo_left_at: null,
    solo_draft: null,
    replacement_id: null,
  };
}

function applySeriesResultToGames(r: Room) {
  if (!r.series?.roundResult || !r.games) return;
  const names = r.seats.map((s) => s.name);
  for (const [side, s] of r.seats.entries()) {
    if (!s.gameId) continue;
    const g = r.games[s.gameId];
    if (g) g.seriesResult = JSON.stringify({ ...r.series, names, side });
  }
}

async function saveSeriesResult(trx: Knex.Transaction, r: Room) {
  if (!r.series?.roundResult) return;
  const names = r.seats.map((s) => s.name);
  for (const [side, s] of r.seats.entries()) {
    if (s.gameId) {
      await trx('timeline_games')
        .where({ id: s.gameId })
        .update({
          series_result: JSON.stringify({ ...r.series, names, side }),
        });
    }
  }
}

function submitFriendGame(g: ActiveFriendGame, input: unknown, autoSubmitted = false) {
  const p = submission.safeParse(input);
  if (!p.success) throw new HttpError(400, 'VALIDATION_FAILED');
  if (g.answer) {
    if (p.data.order.join() !== g.answer.order.join()) throw new HttpError(409, 'STALE_ROUND');
    return;
  }
  if (g.status !== 'playing') throw new HttpError(409, 'STALE_ROUND');
  const result = grade(g.deck, p.data.order);
  g.status = 'sealed';
  g.score = result.score;
  g.pairs = result.pairs;
  g.finishedAt = Date.now();
  g.answer = {
    ...result,
    requestId: p.data.requestId,
    ...(autoSubmitted ? { autoSubmitted: true } : {}),
  };
}

async function applyDealRedisRoom(r: Room, hand: HandSize, deck: Deck) {
  const oldIds = r.seats.map((s) => s.gameId).filter((v): v is string => !!v);
  r.hand = hand;
  r.round = randomUUID();
  r.series ??= newSeries(1);
  r.series.number++;
  r.series.roundResult = null;
  r.phase = 'playing';
  const now = Date.now();
  r.deadline = now + ROUND_MS;
  r.seats = live(r);
  const games: Record<string, ActiveFriendGame> = {};
  for (const s of r.seats) {
    const gameId = randomUUID();
    s.gameId = gameId;
    delete s.draft;
    s.vote = false;
    s.ready = false;
    games[gameId] = {
      id: gameId,
      owner: s.key,
      userId: s.userId,
      displayName: s.name,
      mode: r.mode,
      size: deck.cards.length as HandSize,
      deck,
      status: 'playing',
      answer: null,
      score: null,
      pairs: null,
      seriesResult: null,
      createdAt: now,
      finishedAt: null,
    };
  }
  r.games = games;
  invalidateDraftContext(r.id);
  if (oldIds.length) await clearTimelineRoomDrafts(r.id, oldIds);
}

async function dealRedisRoom(r: Room) {
  await requireNewGames(db);
  const hand = r.hand ?? (r.mode === 'hard' ? 7 : 5);
  const deck = await newDeck(db, r.mode, undefined, hand);
  await applyDealRedisRoom(r, hand, deck);
}

async function maybeRematchRedis(r: Room, connected: Set<string>): Promise<string[]> {
  const active = live(r).filter((s) => connected.has(s.key));
  if (active.length !== 2 || !active.every((s) => s.vote)) return [];
  if (r.series?.status === 'forfeit') return [];
  await requireNewGames(db);
  const hand = r.hand ?? (r.mode === 'hard' ? 7 : 5);
  const deck = await newDeck(db, r.mode, undefined, hand);
  if (r.series?.status === 'won') r.series = newSeries(r.series.bestOf);
  const offline = live(r).filter((s) => !connected.has(s.key));
  for (const s of offline) s.left = true;
  await applyDealRedisRoom(r, hand, deck);
  return offline.map((s) => s.key);
}

async function finishRedisRoom(r: Room, forfeited?: Side) {
  const games = r.games ?? {};
  const now = Date.now();
  const seatGames: Array<{ side: Side; seat: Seat; game: ActiveFriendGame }> = [];
  for (const [idx, s] of r.seats.entries()) {
    if (!s.gameId) continue;
    const g = games[s.gameId];
    if (!g) continue;
    if (g.status === 'sealed') g.status = 'finished';
    seatGames.push({ side: idx as Side, seat: s, game: g });
  }
  if (forfeited !== undefined) {
    const oppSeat = r.seats[1 - forfeited];
    const oppGame = oppSeat?.gameId ? games[oppSeat.gameId] : undefined;
    if (oppGame && oppGame.status === 'playing') {
      oppGame.status = 'cancelled';
      oppGame.finishedAt = now;
    }
  }
  r.phase = 'finished';
  r.deadline = now + WAIT_MS;
  if (r.series) {
    if (forfeited !== undefined) {
      r.series.roundResult = { outcome: 'interrupted', winner: null };
    } else {
      const a = r.seats[0]?.gameId ? games[r.seats[0].gameId]?.score : undefined;
      const b = r.seats[1]?.gameId ? games[r.seats[1].gameId]?.score : undefined;
      if (typeof a !== 'number' || typeof b !== 'number') throw new Error('Missing settled timeline score');
      scoreRound(r.series, a, b);
    }
    applySeriesResultToGames(r);
  }
  if (seatGames.length) {
    await transaction(async (trx) => {
      for (const { game: g } of seatGames) {
        const row = settledFriendGameRow(r, g);
        const inserted = await trx('timeline_games')
          .insert(row)
          .onConflict('id')
          .ignore()
          .returning('id');
        if (g.status === 'finished' && inserted.length) {
          await recordCareer(trx, g.id, g.deck);
        }
      }
    });
  }
  invalidateDraftContext(r.id);
  const gameIds = seatGames.map(({ game: g }) => g.id);
  const hand = r.hand ?? (r.mode === 'hard' ? 7 : 5);
  await Promise.all([
    gameIds.length ? clearTimelineRoomDrafts(r.id, gameIds) : Promise.resolve(),
    ...r.seats.map((s) => invalidateTimelineSummary(s.key, r.mode, hand, 'friend')),
  ]);
}

async function closeRedisRoom(r: Room, extraReleaseKeys: string[] = []) {
  const keys = [...new Set([...live(r).map((s) => s.key), ...extraReleaseKeys])];
  const gameIds = r.seats.map((s) => s.gameId).filter((v): v is string => !!v);
  r.phase = 'closed';
  await deleteTimelineRoom(r.id, r.code);
  invalidateDraftContext(r.id);
  await Promise.all([
    keys.length ? releaseOccupancy(ref(r.id), keys) : Promise.resolve(),
    gameIds.length ? clearTimelineRoomDrafts(r.id, gameIds) : Promise.resolve(),
  ]);
}

async function expireRedisRoom(r: Room) {
  if (r.phase === 'closed' || r.deadline > Date.now()) return;
  if (r.phase === 'playing') {
    const games = r.games ?? {};
    for (const seat of live(r)) {
      if (!seat.gameId) continue;
      const g = games[seat.gameId];
      if (!g || g.status !== 'playing') continue;
      const draft = (await readTimelineRoomDraft(r.id, g.id)) ?? seat.draft;
      const order = draft?.order ?? g.deck.cards.map((c) => c.key);
      submitFriendGame(g, { order, requestId: randomUUID() }, true);
    }
    await finishRedisRoom(r);
    r.revision++;
    await saveTimelineRoom(r);
  } else {
    if (r.phase === 'finished' && r.series?.status === 'active') {
      r.series.status = 'expired';
      applySeriesResultToGames(r);
      await transaction(async (trx) => {
        await saveSeriesResult(trx, r);
      });
    }
    await closeRedisRoom(r);
  }
}

// ---------- Legacy SQL fallback (rolling-upgrade compatibility) ----------

async function claimSql(trx: Knex.Transaction, id: string, key: string) {
  const result = await claimOnce(ref(id), [key]);
  if (!result.ok) throw new HttpError(409, 'ALREADY_IN_ROOM', { occupied: result.conflict });
  onRollback(trx, () => releaseOccupancy(ref(id), [key]));
}

async function saveSql(trx: Knex.Transaction, r: Room) {
  r.revision++;
  await trx('timeline_rooms')
    .where({ id: r.id })
    .update({ status: r.phase, deadline: r.deadline, payload: JSON.stringify(r) });
}

async function finishSql(trx: Knex.Transaction, r: Room, forfeited?: Side) {
  const ids = r.seats.map((s) => s.gameId).filter((v): v is string => !!v);
  await trx('timeline_games').whereIn('id', ids).where({ status: 'sealed' }).update({ status: 'finished' });
  if (forfeited !== undefined) {
    await trx('timeline_games')
      .where({ id: r.seats[1 - forfeited].gameId, status: 'playing' })
      .update({ status: 'cancelled', finished_at: Date.now() });
  }
  r.phase = 'finished';
  r.deadline = Date.now() + WAIT_MS;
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
      const a = byId.get(r.seats[0].gameId),
        b = byId.get(r.seats[1].gameId);
      if (typeof a !== 'number' || typeof b !== 'number') throw new Error('Missing settled timeline score');
      scoreRound(r.series, a, b);
    }
    await saveSeriesResult(trx, r);
  }
}

async function closeSql(trx: Knex.Transaction, r: Room) {
  r.phase = 'closed';
  const keys = live(r).map((s) => s.key);
  onCommit(trx, () => {
    invalidateDraftContext(r.id);
    return releaseOccupancy(ref(r.id), keys);
  });
}

async function expireSql(trx: Knex.Transaction, r: Room) {
  if (r.phase === 'closed' || r.deadline > Date.now()) return;
  if (r.phase === 'playing') {
    const pending = await trx('timeline_games')
      .where({ room_id: r.id, status: 'playing' })
      .whereIn(
        'id',
        live(r).flatMap((s) => (s.gameId ? [s.gameId] : [])),
      )
      .select('id', 'deck');
    for (const row of pending) {
      const seat = r.seats.find((s) => s.gameId === row.id)!;
      const draft = (await readTimelineRoomDraft(r.id, row.id)) ?? seat.draft;
      const order = draft?.order ?? (JSON.parse(row.deck) as Deck).cards.map((c) => c.key);
      await submitIn(trx, row.id, seat, 'friend', { order, requestId: randomUUID() }, true);
    }
    await finishSql(trx, r);
  } else {
    if (r.phase === 'finished' && r.series?.status === 'active') {
      r.series.status = 'expired';
      await saveSeriesResult(trx, r);
    }
    await closeSql(trx, r);
  }
  await saveSql(trx, r);
}

// Commit deadline transitions independently of a subsequent rejected command.
async function withSqlRoom<T>(id: string, action: (trx: Knex.Transaction, r: Room) => Promise<T>): Promise<T> {
  for (;;) {
    const result = await transaction(async (trx) => {
      const row = await lockRow(trx, 'timeline_rooms', { id });
      if (!row) throw new HttpError(404, 'GAME_NOT_FOUND');
      const room: Room = JSON.parse(row.payload);
      // A retiring instance can still create rooms during a rolling update.
      await upgradeRoomCode(trx, row, room);
      if (room.phase !== 'closed' && room.deadline <= Date.now()) {
        await expireSql(trx, room);
        return { transitioned: true } as const;
      }
      return { value: await action(trx, room) } as const;
    });
    if (!('transitioned' in result)) return result.value;
  }
}

async function dealSql(trx: Knex.Transaction, r: Room) {
  await requireNewGames(trx);
  r.hand ??= r.mode === 'hard' ? 7 : 5;
  const deck = await newDeck(trx, r.mode, undefined, r.hand);
  r.round = randomUUID();
  r.series ??= newSeries(1);
  r.series.number++;
  r.series.roundResult = null;
  r.phase = 'playing';
  r.deadline = Date.now() + ROUND_MS;
  r.seats = live(r);
  const oldIds = r.seats.map((s) => s.gameId).filter((v): v is string => !!v);
  onCommit(trx, () => {
    invalidateDraftContext(r.id);
    if (oldIds.length) return clearTimelineRoomDrafts(r.id, oldIds);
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

async function maybeRematchSql(trx: Knex.Transaction, r: Room, connected: Set<string>) {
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
  await dealSql(trx, r);
  return true;
}

// ---------- Public API ----------

export async function createRoom(owner: Owner, mode: Mode, id: string, hand: HandSize = 5, format: BestOf = 1) {
  await resolveOccupancy(owner.key);
  return withRoomLock(id, async () => {
    const existingRedis = await readTimelineRoom(id);
    if (existingRedis) {
      if (!existingRedis.seats.some((s) => s.key === owner.key && !s.left)) throw unavailable();
      return id;
    }
    const existingSql = await db('timeline_rooms').where({ id }).first('payload');
    if (existingSql) {
      const r: Room = JSON.parse(existingSql.payload);
      if (!r.seats.some((s) => s.key === owner.key && !s.left)) throw unavailable();
      return id;
    }
    await requireNewGames(db);
    const now = Date.now();
    const deadline = now + WAIT_MS;
    const ttlSeconds = Math.max(300, Math.ceil((deadline - now) / 1000) + 300);
    let code = randomRoomCode();
    for (let attempt = 0; ; attempt++) {
      if (await reserveTimelineRoomCode(code, id, ttlSeconds)) break;
      if (attempt >= 49) throw new HttpError(503, 'ROOM_ID_EXHAUSTED');
      code = randomRoomCode();
    }
    const claimResult = await claimOnce(ref(id), [owner.key]);
    if (!claimResult.ok) {
      await releaseTimelineRoomCode(code, id);
      throw new HttpError(409, 'ALREADY_IN_ROOM', { occupied: claimResult.conflict });
    }
    const r: Room = {
      id,
      mode,
      hand,
      series: newSeries(format),
      phase: 'waiting',
      round: randomUUID(),
      revision: 1,
      deadline,
      code,
      seats: [member(owner)],
    };
    try {
      await saveTimelineRoom(r);
    } catch (error) {
      await Promise.allSettled([releaseOccupancy(ref(id), [owner.key]), releaseTimelineRoomCode(code, id)]);
      throw error;
    }
    return id;
  });
}

export async function joinRoom(owner: Owner, input: string) {
  const code = input.trim().toUpperCase();
  if (!ROOM_CODE_PATTERN.test(code)) throw new HttpError(400, 'VALIDATION_FAILED');
  await resolveOccupancy(owner.key);
  const redisRoomId = await findTimelineRoomIdByCode(code);
  if (redisRoomId) {
    return withRoomLock(redisRoomId, async () => {
      const r = await readTimelineRoom(redisRoomId);
      if (!r) throw new HttpError(404, 'GAME_NOT_FOUND');
      if (r.phase !== 'closed' && r.deadline <= Date.now()) {
        await expireRedisRoom(r);
      }
      if (r.phase === 'closed') throw new HttpError(404, 'GAME_NOT_FOUND');
      if (live(r).some((s) => s.key === owner.key)) return r.id;
      if (r.phase !== 'waiting') throw new HttpError(409, 'ROOM_STARTED');
      if (live(r).length >= 2) throw new HttpError(409, 'ROOM_FULL');
      const claimResult = await claimOnce(ref(r.id), [owner.key]);
      if (!claimResult.ok) throw new HttpError(409, 'ALREADY_IN_ROOM', { occupied: claimResult.conflict });
      r.seats = [...live(r), member(owner)];
      r.revision++;
      try {
        await saveTimelineRoom(r);
      } catch (error) {
        await releaseOccupancy(ref(r.id), [owner.key]).catch(() => {});
        throw error;
      }
      return r.id;
    });
  }
  // Legacy SQL fallback for rolling-upgrade compatibility
  const row = await db('timeline_rooms').where({ code }).first('id');
  if (!row) throw new HttpError(404, 'GAME_NOT_FOUND');
  return withSqlRoom(row.id, async (trx, r) => {
    if (r.phase === 'closed') throw new HttpError(404, 'GAME_NOT_FOUND');
    if (live(r).some((s) => s.key === owner.key)) return r.id;
    if (r.phase !== 'waiting') throw new HttpError(409, 'ROOM_STARTED');
    if (live(r).length >= 2) throw new HttpError(409, 'ROOM_FULL');
    await claimSql(trx, r.id, owner.key);
    r.seats = [...live(r), member(owner)];
    await saveSql(trx, r);
    return r.id;
  });
}

export async function roomMember(id: string, key: string) {
  const redisRoom = await readTimelineRoom(id);
  if (redisRoom) {
    if (redisRoom.phase === 'closed') return false;
    if (redisRoom.deadline <= Date.now()) {
      return withRoomLock(id, async () => {
        const cur = await readTimelineRoom(id);
        if (!cur) return false;
        if (cur.phase !== 'closed' && cur.deadline <= Date.now()) {
          await expireRedisRoom(cur);
        }
        return cur.phase !== 'closed' && live(cur).some((s) => s.key === key);
      });
    }
    return live(redisRoom).some((s) => s.key === key);
  }
  const row = await db('timeline_rooms').where({ id }).whereNot({ status: 'closed' }).first('payload', 'deadline');
  if (row && Number(row.deadline) <= Date.now()) {
    return withSqlRoom(id, async (_trx, room) => room.phase !== 'closed' && live(room).some((s) => s.key === key));
  }
  return !!row && live(JSON.parse(row.payload)).some((s) => s.key === key);
}

export async function roomView(id: string, owner: Owner) {
  let r = await readTimelineRoom(id);
  if (r) {
    if (r.phase === 'closed') throw new HttpError(404, 'GAME_NOT_FOUND');
    if (r.deadline <= Date.now()) {
      r = await withRoomLock(id, async () => {
        const cur = await readTimelineRoom(id);
        if (!cur) throw new HttpError(404, 'GAME_NOT_FOUND');
        if (cur.phase !== 'closed' && cur.deadline <= Date.now()) {
          await expireRedisRoom(cur);
        }
        return cur;
      });
    }
    const me = live(r).find((s) => s.key === owner.key);
    if (!me || r.phase === 'closed') throw new HttpError(404, 'GAME_NOT_FOUND');
    const mine = me.gameId ? r.games?.[me.gameId] : undefined;
    const [connected, redisDraft] = await Promise.all([
      online(id),
      me.gameId && r.phase === 'playing' && mine?.status === 'playing'
        ? readTimelineRoomDraft(id, me.gameId)
        : Promise.resolve(undefined),
    ]);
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
        const seatGame = s.gameId ? r!.games?.[s.gameId] : undefined;
        return {
          name: s.name,
          me: s.key === owner.key,
          left: s.left,
          ready: s.ready,
          vote: s.vote,
          online: connected.has(s.key),
          submitted: Boolean(seatGame?.answer),
          score: r!.phase === 'finished' ? (seatGame?.score ?? null) : null,
        };
      }),
      game: mine
        ? {
            ...gameView(activeFriendGameToRow(mine), mine.deck),
            ...(mine.status === 'playing'
              ? {
                  draft: redisDraft ?? me.draft ?? { revision: 0, order: mine.deck.cards.map((c) => c.key) },
                }
              : {}),
          }
        : null,
    };
  }

  // Legacy SQL fallback
  const row = await db('timeline_rooms').where({ id }).first('id', 'code', 'status', 'deadline', 'payload');
  if (!row) throw new HttpError(404, 'GAME_NOT_FOUND');
  let sqlRoom: Room = JSON.parse(row.payload);
  if (sqlRoom.phase === 'closed') throw new HttpError(404, 'GAME_NOT_FOUND');
  if (sqlRoom.deadline <= Date.now() || !ROOM_CODE_PATTERN.test(row.code) || sqlRoom.code !== row.code) {
    sqlRoom = await withSqlRoom(id, async (_trx, room) => room);
  }
  const me = live(sqlRoom).find((s) => s.key === owner.key);
  if (!me || sqlRoom.phase === 'closed') throw new HttpError(404, 'GAME_NOT_FOUND');
  const connected = await online(id);
  const oppIds = sqlRoom.seats.map((s) => s.gameId).filter((gid): gid is string => !!gid && gid !== me.gameId);
  const [mine, oppRows, redisDraft] = await Promise.all([
    me.gameId ? db('timeline_games').where({ id: me.gameId }).first() : Promise.resolve(undefined),
    oppIds.length
      ? db('timeline_games')
          .whereIn('id', oppIds)
          .select('id', 'status', 'score', db.raw('CASE WHEN answer IS NOT NULL THEN 1 ELSE 0 END AS answered'))
      : Promise.resolve([]),
    me.gameId && sqlRoom.phase === 'playing' ? readTimelineRoomDraft(id, me.gameId) : Promise.resolve(undefined),
  ]);
  const oppById = new Map(oppRows.map((g) => [g.id, g]));
  if (sqlRoom.phase !== 'playing') invalidateDraftContext(id);
  else if (mine && mine.status !== 'playing') invalidateDraftContext(id, owner.key);
  return {
    id,
    code: sqlRoom.code,
    round: sqlRoom.round,
    revision: sqlRoom.revision,
    deadline: sqlRoom.deadline,
    serverTime: Date.now(),
    mode: sqlRoom.mode,
    hand: sqlRoom.hand ?? (sqlRoom.mode === 'hard' ? 7 : 5),
    phase: sqlRoom.phase,
    series: sqlRoom.series,
    host: live(sqlRoom)[0]?.key === owner.key,
    players: sqlRoom.seats.map((s) => {
      if (s.gameId && s.gameId === me.gameId) {
        return {
          name: s.name,
          me: true,
          left: s.left,
          ready: s.ready,
          vote: s.vote,
          online: connected.has(s.key),
          submitted: !!mine?.answer,
          score: sqlRoom.phase === 'finished' ? (mine?.score ?? null) : null,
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
        score: sqlRoom.phase === 'finished' ? (opp?.score ?? null) : null,
      };
    }),
    game: mine
      ? {
          ...gameView(mine),
          ...(mine.status === 'playing'
            ? {
                draft: redisDraft ?? me.draft ?? { revision: 0, order: (JSON.parse(mine.deck) as Deck).cards.map((c) => c.key) },
              }
            : {}),
        }
      : null,
  };
}

export async function saveDraft(
  owner: Owner,
  a: { id: string; round: string; gameId: string; revision: number; order: string[] },
) {
  const now = Date.now();
  let ctx = getDraftContext(a.id, a.round, owner.key, now);
  if (ctx && ctx.gameId !== a.gameId) ctx = undefined;
  if (!ctx) {
    const redisRoom = await readTimelineRoom(a.id);
    if (redisRoom) {
      const me = live(redisRoom).find((s) => s.key === owner.key);
      if (!me) throw new HttpError(404, 'GAME_NOT_FOUND');
      if (
        redisRoom.round !== a.round ||
        a.gameId !== me.gameId ||
        redisRoom.phase !== 'playing' ||
        redisRoom.deadline <= now
      ) {
        return { closed: true } as const;
      }
      const g = redisRoom.games?.[a.gameId];
      if (!g || g.status !== 'playing') return { closed: true } as const;
      const deckKeys = g.deck.cards.map((c) => c.key);
      ctx = {
        roomId: a.id,
        ownerKey: owner.key,
        gameId: a.gameId,
        deckKeys,
        validCardKeys: new Set(deckKeys),
        deadline: redisRoom.deadline,
        initialDraft: me.draft,
        expiresAt: now + DRAFT_CACHE_TTL_MS,
      };
      setDraftContext(a.id, a.round, owner.key, ctx);
    } else if (kernelRedis()) {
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
      ctx = {
        roomId: a.id,
        ownerKey: owner.key,
        gameId: a.gameId,
        deckKeys,
        validCardKeys: new Set(deckKeys),
        deadline: r.deadline,
        initialDraft: me.draft,
        expiresAt: now + DRAFT_CACHE_TTL_MS,
      };
      setDraftContext(a.id, a.round, owner.key, ctx);
    } else {
      // Legacy SQL room without Redis
      return withSqlRoom(a.id, async (trx, r) => {
        const me = live(r).find((s) => s.key === owner.key);
        if (!me) throw new HttpError(404, 'GAME_NOT_FOUND');
        if (r.round !== a.round || a.gameId !== me.gameId || r.phase !== 'playing') return { closed: true } as const;
        const gameRowData = await trx('timeline_games').where({ id: a.gameId, status: 'playing' }).first('deck');
        if (!gameRowData) return { closed: true } as const;
        const current = me.draft ?? { revision: 0, order: (JSON.parse(gameRowData.deck) as Deck).cards.map((c) => c.key) };
        const cards = new Set(current.order);
        if (
          a.order.length !== cards.size ||
          new Set(a.order).size !== cards.size ||
          !a.order.every((key) => cards.has(key))
        )
          throw new HttpError(400, 'VALIDATION_FAILED');
        if (a.revision !== current.revision || a.order.every((key, i) => key === current.order[i])) return current;
        me.draft = { revision: current.revision + 1, order: a.order };
        await saveSql(trx, r);
        return me.draft;
      });
    }
  }
  const { validCardKeys, deckKeys, deadline, initialDraft } = ctx;
  if (
    a.order.length !== validCardKeys.size ||
    new Set(a.order).size !== validCardKeys.size ||
    !a.order.every((key) => validCardKeys.has(key))
  ) {
    throw new HttpError(400, 'VALIDATION_FAILED');
  }
  const current = (await readTimelineRoomDraft(a.id, a.gameId)) ?? initialDraft ?? { revision: 0, order: deckKeys };
  if (a.revision !== current.revision || a.order.every((key, i) => key === current.order[i])) return current;
  const next = { revision: current.revision + 1, order: a.order };
  await writeTimelineRoomDraft(a.id, a.gameId, next, deadline);
  return next;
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
  const handled = await withRoomLock(a.id, async () => {
    const r = await readTimelineRoom(a.id);
    if (!r) return false;
    if (r.phase !== 'closed' && r.deadline <= Date.now()) {
      await expireRedisRoom(r);
    }
    const me = live(r).find((s) => s.key === owner.key);
    if (!me || r.phase === 'closed') throw new HttpError(404, 'GAME_NOT_FOUND');
    if (a.round !== r.round) throw unavailable();

    let releaseKeys: string[] = [];
    let invalidateMeSummary = false;

    if (a.action === 'leave') {
      me.left = true;
      const myGame = me.gameId ? r.games?.[me.gameId] : undefined;
      if (myGame && myGame.status === 'playing') {
        myGame.status = 'abandoned';
        myGame.finishedAt = Date.now();
        invalidateMeSummary = true;
      }
      releaseKeys.push(owner.key);
      if (r.series?.status === 'active' && r.series.number > 0) {
        const side = r.seats.indexOf(me) as Side;
        r.series.status = 'forfeit';
        r.series.winner = side === 0 ? 1 : 0;
        if (r.phase === 'playing') {
          await finishRedisRoom(r, side);
        } else {
          applySeriesResultToGames(r);
          await transaction(async (trx) => {
            await saveSeriesResult(trx, r);
          });
        }
      }
    } else if (a.action === 'ready' && r.phase === 'waiting') {
      me.ready = a.wanted === true;
    } else if (a.action === 'start' && r.phase === 'waiting') {
      const seats = live(r);
      if (
        seats[0] !== me ||
        seats.length !== 2 ||
        !seats.every((s) => connected.has(s.key) && (s === me || s.ready))
      ) {
        throw unavailable();
      }
      await dealRedisRoom(r);
    } else if (
      a.action === 'submit' &&
      (r.phase === 'playing' || r.phase === 'finished') &&
      a.gameId &&
      a.gameId === me.gameId
    ) {
      const g = r.games?.[a.gameId];
      if (!g || g.owner !== owner.key) throw new HttpError(404, 'GAME_NOT_FOUND');
      submitFriendGame(g, { order: a.order, requestId: a.requestId });
      invalidateDraftContext(r.id, owner.key);
    } else if (a.action === 'vote' && r.phase === 'finished') {
      me.vote = a.wanted === true;
    } else {
      throw unavailable();
    }

    if (r.phase === 'playing') {
      const hasPending = live(r).some((s) => s.gameId && r.games?.[s.gameId]?.status === 'playing');
      if (!hasPending) await finishRedisRoom(r);
    }

    if (!live(r).length) {
      await closeRedisRoom(r, releaseKeys);
      releaseKeys = [];
    } else {
      if (r.phase === 'finished' && a.action !== 'submit') {
        const offlineKeys = await maybeRematchRedis(r, connected);
        if (offlineKeys.length) releaseKeys.push(...offlineKeys);
      }
      r.revision++;
      await saveTimelineRoom(r);
    }

    if (a.action === 'leave') {
      invalidateDraftContext(r.id, owner.key);
    }
    const postTasks: Promise<unknown>[] = [];
    if (releaseKeys.length) postTasks.push(releaseOccupancy(ref(r.id), [...new Set(releaseKeys)]));
    if (invalidateMeSummary) {
      postTasks.push(invalidateTimelineSummary(owner.key, r.mode, r.hand ?? (r.mode === 'hard' ? 7 : 5), 'friend'));
    }
    if (postTasks.length) await Promise.all(postTasks);
    return true;
  });
  if (handled) return;

  // Legacy SQL fallback
  await withSqlRoom(a.id, async (trx, r) => {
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
        if (r.phase === 'playing') await finishSql(trx, r, side);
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
      await dealSql(trx, r);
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
      if (!pending) await finishSql(trx, r);
    }
    if (!live(r).length) await closeSql(trx, r);
    else if (r.phase === 'finished' && a.action !== 'submit') await maybeRematchSql(trx, r, connected);
    await saveSql(trx, r);
  });
}

export async function presenceChanged(id: string, key: string, isOnline: boolean) {
  const connected = await online(id);
  const handled = await withRoomLock(id, async () => {
    const r = await readTimelineRoom(id);
    if (!r) return false;
    if (r.phase !== 'closed' && r.deadline <= Date.now()) {
      await expireRedisRoom(r);
      return true;
    }
    const s = live(r).find((seat) => seat.key === key);
    if (!s || r.phase === 'closed') return true;
    if (!isOnline && !connected.has(key)) {
      s.vote = false;
      s.ready = false;
    }
    let offlineKeys: string[] = [];
    if (r.phase === 'finished') {
      offlineKeys = await maybeRematchRedis(r, connected);
    }
    r.revision++;
    await saveTimelineRoom(r);
    if (offlineKeys.length) await releaseOccupancy(ref(r.id), offlineKeys);
    return true;
  });
  if (handled) return;

  // Legacy SQL fallback (ignore if room was already closed and deleted from Redis)
  const legacy = await db('timeline_rooms').where({ id }).first('id');
  if (!legacy) return;
  await withSqlRoom(id, async (trx, r) => {
    const s = live(r).find((seat) => seat.key === key);
    if (!s || r.phase === 'closed') return;
    if (!isOnline && !connected.has(key)) {
      s.vote = false;
      s.ready = false;
    }
    if (r.phase === 'finished') await maybeRematchSql(trx, r, connected);
    await saveSql(trx, r);
  });
}

export async function expireRooms(notify: (id: string) => void) {
  const now = Date.now();
  const [redisIds, sqlRows] = await Promise.all([
    listDueTimelineRoomIds(now, 64),
    db('timeline_rooms')
      .whereIn('status', ['waiting', 'playing', 'finished'])
      .where('deadline', '<=', now)
      .orderBy('deadline')
      .limit(64)
      .select('id'),
  ]);
  const ids = new Set<string>(redisIds);
  for (const row of sqlRows) ids.add(row.id);
  for (const id of ids) {
    await checkRoomDeadline(id);
    notify(id);
  }
}

export async function purgeClosedRooms() {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  await db('timeline_rooms')
    .whereIn(
      'id',
      db('timeline_rooms').where({ status: 'closed' }).where('deadline', '<=', cutoff).limit(100).select('id'),
    )
    .delete();
}

export async function checkRoomDeadline(id: string) {
  const handled = await withRoomLock(id, async () => {
    const r = await readTimelineRoom(id);
    if (!r) return false;
    if (r.phase !== 'closed' && r.deadline <= Date.now()) {
      await expireRedisRoom(r);
    }
    return true;
  });
  if (handled) return;
  const legacy = await db('timeline_rooms').where({ id }).first('id');
  if (!legacy) {
    await deleteTimelineRoom(id);
    return;
  }
  await withSqlRoom(id, async () => {});
}
