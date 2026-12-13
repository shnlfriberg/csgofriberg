import type { Knex } from 'knex';
import { randomUUID, randomInt } from 'node:crypto';
import { z } from 'zod';
import { isPg, withShareLock } from '../../../server/src/db/dialect';
import { db } from '../../../server/src/db/knex';
import { HttpError } from '../../../server/src/middleware/common';
import { transaction, lockRow, fingerprint, onCommit } from '../../../server/src/db/transaction';
import type { SoloVariantAdapter } from '../../../server/src/services/soloGames';
import { withKeyLock } from '../../../server/src/services/keyLock';
import { buildCatalog, drawTopic, MIN_PEOPLE, readCatalog, type Catalog } from './catalog';
import { LOCAL_ID_MIN } from '../../../server/src/services/gridRosterSource';
import { onPlayerListChanged } from '../../../server/src/services/playerCache';
import { invalidateChainPersonalStats } from './stats';
import {
  createActiveChainGame,
  deleteActiveChainGame,
  listOverdueChainSoloGameIds,
  readActiveChainGame,
  readActiveChainRoster,
  readActiveChainSoloSlot,
  saveActiveChainGame,
  transferActiveChainSoloSlot,
  type ActiveChainGame,
  type ActiveChainMove,
  type ChainPositionState,
  type ChainRosterItem,
} from './activeStore';

export type Scene = 'solo' | 'friend' | 'match';
export interface Owner {
  key: string;
  name: string;
  userId?: number | null;
}
type RosterItem = ChainRosterItem;
interface Position extends ChainPositionState {
  roster: RosterItem[];
}
export const guessSchema = z
  .object({
    requestId: z.uuid(),
    playerId: z.number().int().positive(),
    turn: z.number().int().nonnegative(),
  })
  .strict();
type Guess = z.infer<typeof guessSchema>;
const missing = () => new HttpError(404, 'GAME_NOT_FOUND');
const catalogCache = new Map<string, { version: string; edition: Catalog; expiresAt: number }>();
onPlayerListChanged(() => {
  catalogCache.clear();
});

async function inTx<T>(k: Knex, fn: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  if (k.isTransaction) return fn(k as Knex.Transaction);
  return transaction(fn);
}

async function getCachedCatalog(
  k: Knex,
  rulesVersion: string,
  gridVersion: string | null,
  options: Catalog['options'],
): Promise<{ version: string; edition: Catalog }> {
  const key = `${rulesVersion}:${gridVersion ?? ''}`;
  const hit = catalogCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return { version: hit.version, edition: hit.edition };
  // Grid profiles and difficulty membership can change independently of the chain's published topic rules.
  const edition = await buildCatalog(k, options);
  const version = fingerprint(edition);
  if (version !== rulesVersion) {
    await k('chain_editions')
      .insert({ version, payload: JSON.stringify(edition), actor: 'grid-roster', created_at: Date.now() })
      .onConflict('version')
      .ignore();
  }
  const cacheEntry = () => {
    catalogCache.set(key, { version, edition, expiresAt: Date.now() + 60_000 });
    if (catalogCache.size > 16) catalogCache.delete(catalogCache.keys().next().value!);
  };
  if (k.isTransaction) onCommit(k as Knex.Transaction, cacheEntry);
  else cacheEntry();
  return { version, edition };
}
export async function eligibility(k: Knex, lock = false) {
  const query = k('players as p')
    .leftJoin('chain_eligibility as e', 'e.player_id', 'p.id')
    .leftJoin('grid_player_access as a', 'a.id', 'p.id')
    .where('p.is_enabled', true)
    .where(function () {
      this.whereNull('a.id').orWhere('a.enabled', true);
    })
    .select('p.id', 'e.generation', 'a.generation as gridGeneration');
  if (lock) withShareLock(k, query, 'p');
  const rows = await query;
  const enabled = new Map<number, number>(
    rows.map((p) => [Number(p.id), Number(p.generation ?? 0) + Number(p.gridGeneration ?? 0)]),
  );
  const locals = await k('grid_player_access')
    .where('id', '>=', LOCAL_ID_MIN)
    .where({ enabled: true })
    .select('id', 'generation');
  for (const row of locals) enabled.set(Number(row.id), Number(row.generation));
  return enabled;
}
export async function createGame(
  k: Knex,
  scene: Scene,
  owners: Owner[],
  roomId: string | null,
  previous?: { family: string; first: number },
) {
  const ptrQuery = k('chain_catalog').where({ id: 1 });
  if (k.isTransaction) withShareLock(k, ptrQuery);
  const ptr = await ptrQuery.first('version');
  if (!ptr?.version) throw new HttpError(503, 'CHAIN_NO_TOPIC');
  const rules = await readCatalog(k, ptr.version);
  const gridQuery = k('grid_catalog').where({ id: 1 });
  if (k.isTransaction) withShareLock(k, gridQuery);
  const gridPtr = await gridQuery.first('version');
  const published = new Set(rules.topics.filter((t) => t.enabled).map((t) => t.key));
  const enabled = await eligibility(k, Boolean(k.isTransaction));
  const { version, edition } = await getCachedCatalog(k, ptr.version, gridPtr?.version ?? null, rules.options);
  const roster: RosterItem[] = edition.people.flatMap((p) =>
    p.ids.flatMap((id, i) =>
      enabled.has(id) ? [{ id, nickname: p.names[i], person: p.key, generation: enabled.get(id)! }] : [],
    ),
  );
  const people = new Set(roster.map((p) => p.person));
  const pool = edition.topics
    .filter((t) => t.enabled && published.has(t.key))
    .map((t) => ({ ...t, members: t.members.filter((p) => people.has(p)) }))
    .filter((t) => t.members.length >= MIN_PEOPLE);
  const recent = new Set<string>();
  for (const owner of owners) {
    const rows = await k('chain_games as g')
      .join('chain_seats as s', 's.game_id', 'g.id')
      .where('s.career_owner', owner.key)
      .orderBy('g.created_at', 'desc')
      .limit(5)
      .select('g.topic');
    rows.forEach((r) => recent.add(r.topic));
  }
  const topic = drawTopic(pool, recent, previous?.family);
  const first = scene === 'solo' ? 0 : previous ? 1 - previous.first : randomInt(2);
  const clocks = owners.map(() => (scene === 'solo' ? 120000 : 60000));
  const position: ChainPositionState = {
    answers: topic.members,
    family: topic.family,
    active: first,
    first,
    clocks,
    startingLives: 5,
    turn: 0,
    end: null,
  };
  const now = Date.now(),
    id = randomUUID();
  const active: ActiveChainGame = {
    id,
    version,
    topic: topic.key,
    scene,
    roomId,
    createdAt: now,
    deadline: now + clocks[first],
    position,
    seats: owners.map((s, side) => ({
      side,
      name: s.name,
      owner: s.key,
      careerOwner: s.key,
      score: 0,
      outcome: null,
    })),
    moves: [],
  };
  await createActiveChainGame(active, roster);
  return id;
}

async function eligibleRoster(k: Knex, roster: RosterItem[]) {
  const enabled = await eligibility(k);
  return roster.filter((r) => enabled.get(r.id) === r.generation);
}

export async function chainPlayerList(k: Knex, id: string, owner: string) {
  const active = await readActiveChainGame(id);
  if (active) {
    const owns =
      active.scene === 'solo'
        ? active.seats.some((s) => s.careerOwner === owner)
        : active.seats.some((s) => s.owner === owner);
    if (!owns) throw missing();
    const storedRoster = active.position.end ? [] : ((await readActiveChainRoster(id)) ?? []);
    const roster = active.position.end ? [] : await eligibleRoster(k, storedRoster);
    return { version: id + '-' + roster.length, players: roster.map(({ id, nickname }) => ({ id, nickname })) };
  }
  const row = await k('chain_games as g')
    .join('chain_seats as s', 's.game_id', 'g.id')
    .where('g.id', id)
    .where(function () {
      this.where(function () {
        this.where('g.scene', 'solo').orWhere('g.finished', true);
      })
        .where('s.career_owner', owner)
        .orWhere(function () {
          this.whereNot('g.scene', 'solo').where('g.finished', false).where('s.owner', owner);
        });
    })
    .first('g.payload', 'g.finished');
  if (!row) throw missing();
  const roster = row.finished ? [] : await eligibleRoster(k, (JSON.parse(row.payload) as Position).roster);
  return { version: id + '-' + roster.length, players: roster.map(({ id, nickname }) => ({ id, nickname })) };
}

async function settleActiveChainGame(k: Knex, active: ActiveChainGame, roster: RosterItem[]) {
  const fullPosition: Position = {
    ...active.position,
    roster,
  };
  await inTx(k, async (trx) => {
    await trx('chain_games')
      .insert({
        id: active.id,
        version: active.version,
        topic: active.topic,
        scene: active.scene,
        room_id: active.roomId,
        slot: null,
        created_at: active.createdAt,
        deadline: active.deadline,
        finished: true,
        payload: JSON.stringify(fullPosition),
      })
      .onConflict('id')
      .ignore();
    if (active.seats.length) {
      await trx('chain_seats')
        .insert(
          active.seats.map((s) => ({
            game_id: active.id,
            side: s.side,
            name: s.name,
            owner: s.owner,
            career_owner: s.careerOwner,
            score: s.score,
            outcome: s.outcome,
          })),
        )
        .onConflict(['game_id', 'side'])
        .ignore();
    }
    for (let i = 0; i < active.moves.length; i += 50) {
      const chunk = active.moves.slice(i, i + 50);
      await trx('chain_moves')
        .insert(
          chunk.map((m) => ({
            game_id: active.id,
            request_id: m.requestId,
            side: m.side,
            turn: m.turn,
            player_id: m.playerId,
            person: m.person,
            accepted: m.accepted,
            nickname: m.nickname,
            verdict: m.verdict,
            at: m.at,
            remaining: m.remaining,
          })),
        )
        .onConflict(['game_id', 'request_id'])
        .ignore();
    }
    const owners = active.seats.map((seat) => seat.careerOwner);
    onCommit(trx, () => invalidateChainPersonalStats(...owners));
  });
  await deleteActiveChainGame(active);
}

async function activeGameState(
  k: Knex,
  active: ActiveChainGame,
  owner: string | null,
  guess?: Guess,
) {
  const seats = active.seats;
  const mine =
    active.scene === 'solo' || Boolean(active.position.end)
      ? seats.find((s) => s.careerOwner === owner)
      : seats.find((s) => s.owner === owner);
  if (owner && !mine) throw missing();
  const p = active.position;
  const storedRoster = (await readActiveChainRoster(active.id)) ?? [];
  let roster: RosterItem[] = [];
  if (!p.end) {
    if (guess && k.isTransaction && isPg(k)) {
      await withShareLock(k, k('players').where({ id: guess.playerId })).first('id');
      await withShareLock(k, k('grid_player_access').where({ id: guess.playerId })).first('id');
    }
    roster = await eligibleRoster(k, storedRoster);
  }
  const people = new Set(roster.map((r) => r.person)),
    answers = new Set(p.answers.filter((a) => people.has(a)));
  const moves = active.moves;
  // The opening snapshot defines the rules. Older games and replays have no life limit.
  const maxLives = p.startingLives ?? null;
  function remainingLives(side: number) {
    if (maxLives === null) return null;
    const misses = moves.filter((m) => m.side === side && (m.verdict === 'wrong' || m.verdict === 'repeat'));
    return Math.max(0, maxLives - misses.length);
  }
  const accepted = new Set<string>(moves.filter((m) => m.accepted).map((m) => m.accepted!));
  const full = () => [...answers].every((a) => accepted.has(a));
  const now = Date.now();
  let deadline = Number(active.deadline),
    feedback: string | null = null,
    changed = false;
  const prior = guess && moves.find((m) => m.requestId === guess.requestId);
  if (
    prior &&
    (prior.side !== mine?.side || prior.playerId !== guess!.playerId || prior.turn !== guess!.turn)
  )
    throw new HttpError(409, 'STALE_ROUND');
  if (!p.end) {
    if (now >= deadline) {
      p.clocks[p.active] = 0;
      p.end = 'timeout';
    } else if (full()) {
      p.clocks[p.active] = deadline - now;
      p.end = 'full';
    } else if (guess && !prior && mine) {
      if (guess.turn !== p.turn || p.active !== mine.side) throw new HttpError(409, 'STALE_ROUND');
      const player = roster.find((r) => r.id === guess.playerId);
      if (!player) feedback = 'unavailable';
      else {
        feedback = accepted.has(player.person) ? 'repeat' : answers.has(player.person) ? 'correct' : 'wrong';
        const correct = feedback === 'correct';
        const move: ActiveChainMove = {
          requestId: guess.requestId,
          side: mine.side,
          turn: p.turn,
          playerId: player.id,
          person: player.person,
          accepted: correct ? player.person : null,
          nickname: player.nickname,
          verdict: feedback,
          at: now,
          remaining: deadline - now,
        };
        moves.push(move);
        changed = true;
        if (correct) {
          accepted.add(player.person);
          mine.score++;
          p.clocks[p.active] = deadline - now;
          p.turn++;
          if (full()) p.end = 'full';
          else if (seats.length === 2) {
            p.active = 1 - p.active;
            deadline = now + p.clocks[p.active];
          }
        } else if (remainingLives(mine.side) === 0) {
          p.clocks[p.active] = deadline - now;
          p.end = 'outOfLives';
        }
      }
    }
    if (p.end) {
      for (const seat of seats) {
        seat.outcome =
          seats.length === 1 ? p.end : p.end === 'full' ? 'draw' : seat.side === p.active ? 'loss' : 'win';
      }
      active.deadline = deadline;
      await settleActiveChainGame(k, active, storedRoster);
    } else if (changed) {
      active.deadline = deadline;
      await saveActiveChainGame(active);
    }
  }
  return {
    variant: 'cs-chain',
    mode: active.scene === 'solo' ? 'practice' : active.scene,
    scene: active.scene,
    gameId: active.id,
    topic: active.topic,
    family: p.family,
    first: p.first,
    turn: p.turn,
    active: p.active,
    deadline,
    serverTime: now,
    finished: !!p.end,
    end: p.end,
    maxLives,
    feedback: prior?.verdict ?? feedback,
    me: mine?.side ?? -1,
    seats: seats.map((s) => ({
      name: s.name,
      score: s.score,
      side: s.side,
      outcome: s.outcome,
      remaining: p.clocks[s.side],
      lives: remainingLives(s.side),
    })),
    eligibleCount: p.end ? 0 : roster.length,
    moves: moves
      .filter((m) => m.accepted || m.side === mine?.side)
      .map((m) => ({
        side: m.side,
        turn: m.turn,
        nickname: m.nickname,
        verdict: m.verdict,
        at: Number(m.at),
        remaining: m.remaining,
      })),
  };
}

async function sqlGameState(k: Knex, id: string, owner: string | null, guess?: Guess) {
  const quick = await k('chain_games').where({ id }).first();
  if (!quick) throw missing();
  if (quick.finished) {
    const seats = await k('chain_seats').where({ game_id: id }).orderBy('side');
    const mine = seats.find((s) => s.career_owner === owner);
    if (owner && !mine) throw missing();
    const p: Position = JSON.parse(quick.payload);
    const moves = await k('chain_moves').where({ game_id: id }).orderBy('at').orderBy('turn');
    const maxLives = p.startingLives ?? null;
    function remainingLives(side: number) {
      if (maxLives === null) return null;
      const misses = moves.filter((m) => m.side === side && (m.verdict === 'wrong' || m.verdict === 'repeat'));
      return Math.max(0, maxLives - misses.length);
    }
    const prior = guess && moves.find((m) => m.request_id === guess.requestId);
    if (
      prior &&
      (prior.side !== mine?.side || prior.player_id !== guess!.playerId || prior.turn !== guess!.turn)
    )
      throw new HttpError(409, 'STALE_ROUND');
    return {
      variant: 'cs-chain',
      mode: quick.scene === 'solo' ? 'practice' : quick.scene,
      scene: quick.scene,
      gameId: id,
      topic: quick.topic,
      family: p.family,
      first: p.first,
      turn: p.turn,
      active: p.active,
      deadline: Number(quick.deadline),
      serverTime: Date.now(),
      finished: true,
      end: p.end,
      maxLives,
      feedback: prior?.verdict ?? null,
      me: mine?.side ?? -1,
      seats: seats.map((s) => ({
        name: s.name,
        score: s.score,
        side: s.side,
        outcome: s.outcome,
        remaining: p.clocks[s.side],
        lives: remainingLives(s.side),
      })),
      eligibleCount: 0,
      moves: moves
        .filter((m) => m.accepted || m.side === mine?.side)
        .map((m) => ({
          side: m.side,
          turn: m.turn,
          nickname: m.nickname,
          verdict: m.verdict,
          at: Number(m.at),
          remaining: m.remaining,
        })),
    };
  }
  return inTx(k, async (trx) => {
    const g = await lockRow(trx, 'chain_games', { id });
    if (!g) throw missing();
    const seats = await trx('chain_seats').where({ game_id: id }).orderBy('side');
    const mine =
      g.scene === 'solo' || g.finished
        ? seats.find((s) => s.career_owner === owner)
        : seats.find((s) => s.owner === owner);
    if (owner && !mine) throw missing();
    const p: Position = JSON.parse(g.payload);
    let roster: RosterItem[] = [];
    if (!p.end) {
      if (guess && isPg(trx)) {
        await withShareLock(trx, trx('players').where({ id: guess.playerId })).first('id');
        await withShareLock(trx, trx('grid_player_access').where({ id: guess.playerId })).first('id');
      }
      roster = await eligibleRoster(trx, p.roster);
    }
    const people = new Set(roster.map((r) => r.person)),
      answers = new Set(p.answers.filter((a) => people.has(a)));
    const moves = await trx('chain_moves').where({ game_id: id }).orderBy('at').orderBy('turn');
    // The opening snapshot defines the rules. Older games and replays have no life limit.
    const maxLives = p.startingLives ?? null;
    function remainingLives(side: number) {
      if (maxLives === null) return null;
      const misses = moves.filter((m) => m.side === side && (m.verdict === 'wrong' || m.verdict === 'repeat'));
      return Math.max(0, maxLives - misses.length);
    }
    const accepted = new Set<string>(moves.filter((m) => m.accepted).map((m) => m.accepted));
    const full = () => [...answers].every((a) => accepted.has(a));
    const now = Date.now();
    let deadline = Number(g.deadline),
      feedback: string | null = null,
      changed = false;
    const prior = guess && moves.find((m) => m.request_id === guess.requestId);
    if (
      prior &&
      (prior.side !== mine?.side || prior.player_id !== guess!.playerId || prior.turn !== guess!.turn)
    )
      throw new HttpError(409, 'STALE_ROUND');
    if (!p.end) {
      if (now >= deadline) {
        p.clocks[p.active] = 0;
        p.end = 'timeout';
      } else if (full()) {
        p.clocks[p.active] = deadline - now;
        p.end = 'full';
      } else if (guess && !prior && mine) {
        if (guess.turn !== p.turn || p.active !== mine.side) throw new HttpError(409, 'STALE_ROUND');
        const player = roster.find((r) => r.id === guess.playerId);
        if (!player) feedback = 'unavailable';
        else {
          feedback = accepted.has(player.person) ? 'repeat' : answers.has(player.person) ? 'correct' : 'wrong';
          const correct = feedback === 'correct';
          const move = {
            game_id: id,
            request_id: guess.requestId,
            side: mine.side,
            turn: p.turn,
            player_id: player.id,
            person: player.person,
            accepted: correct ? player.person : null,
            nickname: player.nickname,
            verdict: feedback,
            at: now,
            remaining: deadline - now,
          };
          await trx('chain_moves').insert(move);
          moves.push(move);
          if (correct) {
            accepted.add(player.person);
            mine.score++;
            await trx('chain_seats').where({ game_id: id, side: mine.side }).update({ score: mine.score });
            p.clocks[p.active] = deadline - now;
            p.turn++;
            changed = true;
            if (full()) p.end = 'full';
            else if (seats.length === 2) {
              p.active = 1 - p.active;
              deadline = now + p.clocks[p.active];
            }
          } else if (remainingLives(mine.side) === 0) {
            p.clocks[p.active] = deadline - now;
            p.end = 'outOfLives';
          }
        }
      }
      if (p.end) {
        changed = true;
        for (const seat of seats) {
          seat.outcome =
            seats.length === 1 ? p.end : p.end === 'full' ? 'draw' : seat.side === p.active ? 'loss' : 'win';
          await trx('chain_seats').where({ game_id: id, side: seat.side }).update({ outcome: seat.outcome });
        }
        const owners = seats.map((seat) => seat.career_owner);
        onCommit(trx, () => invalidateChainPersonalStats(...owners));
      }
      if (changed)
        await trx('chain_games')
          .where({ id })
          .update({
            payload: JSON.stringify(p),
            deadline,
            finished: !!p.end,
            ...(p.end ? { slot: null } : {}),
          });
    }
    return {
      variant: 'cs-chain',
      mode: g.scene === 'solo' ? 'practice' : g.scene,
      scene: g.scene,
      gameId: id,
      topic: g.topic,
      family: p.family,
      first: p.first,
      turn: p.turn,
      active: p.active,
      deadline,
      serverTime: now,
      finished: !!p.end,
      end: p.end,
      maxLives,
      feedback: prior?.verdict ?? feedback,
      me: mine?.side ?? -1,
      seats: seats.map((s) => ({
        name: s.name,
        score: s.score,
        side: s.side,
        outcome: s.outcome,
        remaining: p.clocks[s.side],
        lives: remainingLives(s.side),
      })),
      eligibleCount: p.end ? 0 : roster.length,
      moves: moves
        .filter((m) => m.accepted || m.side === mine?.side)
        .map((m) => ({
          side: m.side,
          turn: m.turn,
          nickname: m.nickname,
          verdict: m.verdict,
          at: Number(m.at),
          remaining: m.remaining,
        })),
    };
  });
}

export async function gameState(k: Knex, id: string, owner: string | null, guess?: Guess) {
  return withKeyLock('chain:game:' + id, async () => {
    const active = await readActiveChainGame(id);
    if (active) {
      return activeGameState(k, active, owner, guess);
    }
    return sqlGameState(k, id, owner, guess);
  });
}

export async function finishedReplay(id: string, owner: string) {
  const g = await db('chain_games').where({ id }).first();
  if (!g) throw missing();
  const seats = await db('chain_seats').where({ game_id: id }).orderBy('side');
  const mine =
    g.scene === 'solo' || g.finished
      ? seats.find((s) => s.career_owner === owner)
      : seats.find((s) => s.owner === owner);
  if (!mine) throw missing();
  const p: Position = JSON.parse(g.payload);
  if (!g.finished || !p.end) throw new HttpError(409, 'GAME_NOT_FINISHED');
  const moves = await db('chain_moves').where({ game_id: id }).orderBy('at').orderBy('turn');
  const maxLives = p.startingLives ?? null;
  function remainingLives(side: number) {
    if (maxLives === null) return null;
    const misses = moves.filter((m) => m.side === side && (m.verdict === 'wrong' || m.verdict === 'repeat'));
    return Math.max(0, maxLives - misses.length);
  }
  return {
    variant: 'cs-chain',
    mode: g.scene === 'solo' ? 'practice' : g.scene,
    scene: g.scene,
    gameId: id,
    topic: g.topic,
    family: p.family,
    first: p.first,
    turn: p.turn,
    active: p.active,
    deadline: Number(g.deadline),
    serverTime: Date.now(),
    finished: true,
    end: p.end,
    maxLives,
    feedback: null,
    me: mine.side,
    seats: seats.map((s) => ({
      name: s.name,
      score: s.score,
      side: s.side,
      outcome: s.outcome,
      remaining: p.clocks[s.side],
      lives: remainingLives(s.side),
    })),
    eligibleCount: 0,
    moves: moves
      .filter((m) => m.accepted || m.side === mine.side)
      .map((m) => ({
        side: m.side,
        turn: m.turn,
        nickname: m.nickname,
        verdict: m.verdict,
        at: Number(m.at),
        remaining: m.remaining,
      })),
  };
}

export const chainSolo: SoloVariantAdapter = {
  guessRateLimit: { name: 'chain-guess', limit: 240, windowSeconds: 60 },
  async owns(id, o) {
    const active = await readActiveChainGame(id);
    if (active) {
      return active.scene === 'solo' && active.seats.some((s) => s.careerOwner === o.key);
    }
    return !!(await db('chain_games as g')
      .join('chain_seats as s', 's.game_id', 'g.id')
      .where({ 'g.id': id, 'g.scene': 'solo', 's.career_owner': o.key })
      .first('g.id'));
  },
  start: ({ owner }, mode) => {
    if (mode !== 'practice') throw new HttpError(400, 'VALIDATION_FAILED');
    return withKeyLock('chain:solo:' + owner.key, async () => {
      const slotId = await readActiveChainSoloSlot(owner.key);
      if (slotId) {
        const active = await readActiveChainGame(slotId);
        if (active) {
          const v = await gameState(db, slotId, owner.key);
          if (!v.finished) return v;
        }
      }
      const old = await db('chain_games').where({ slot: owner.key }).first('id');
      if (old) {
        const v = await gameState(db, old.id, owner.key);
        if (!v.finished) return v;
      }
      const id = await createGame(db, 'solo', [owner], null);
      return gameState(db, id, owner.key);
    });
  },
  state: ({ owner }, id) => gameState(db, id, owner.key),
  guess: ({ owner }, id, input) => {
    const result = guessSchema.safeParse(input);
    if (!result.success) throw new HttpError(400, 'VALIDATION_FAILED');
    return gameState(db, id, owner.key, result.data);
  },
  async exit({ owner }, id) {
    await gameState(db, id, owner.key);
  },
};

export async function expireSolo(now = Date.now()) {
  const activeIds = await listOverdueChainSoloGameIds(now, 80);
  for (const id of activeIds) {
    try {
      await gameState(db, id, null);
    } catch (e) {
      if (!(e instanceof HttpError && e.code === 'GAME_NOT_FOUND')) throw e;
    }
  }
  const rows = await db('chain_games')
    .where({ scene: 'solo', finished: false })
    .where('deadline', '<=', now)
    .limit(80)
    .select('id');
  for (const r of rows) {
    try {
      await gameState(db, r.id, null);
    } catch (e) {
      if (!(e instanceof HttpError && e.code === 'GAME_NOT_FOUND')) throw e;
    }
  }
}

export async function claimChain(guest: string, userId: number) {
  const old = 'g:' + guest,
    next = 'u:' + userId;
  await withKeyLock('chain:solo:' + old, async () => {
    const activeId = await readActiveChainSoloSlot(old);
    if (!activeId) return;
    await withKeyLock('chain:game:' + activeId, async () => {
      const active = await readActiveChainGame(activeId);
      if (!active || active.scene !== 'solo') return;
      for (const seat of active.seats) {
        if (seat.careerOwner === old) seat.careerOwner = next;
      }
      await saveActiveChainGame(active);
      await transferActiveChainSoloSlot(old, next, activeId, active.deadline);
    });
  });
  return transaction(async (k) => {
    const active = await k('chain_games').where({ slot: old }).first('id');
    if (active) {
      await lockRow(k, 'chain_games', { id: active.id });
      const other = await k('chain_games').where({ slot: next }).first('id');
      await k('chain_games')
        .where({ id: active.id, slot: old })
        .update({ slot: other ? null : next });
    }
    const claimed = await k('chain_seats')
      .where({ career_owner: old })
      .whereNotIn('game_id', k('chain_seats').select('game_id').where({ career_owner: next }))
      .update({ career_owner: next });
    if (claimed > 0) onCommit(k, () => invalidateChainPersonalStats(old, next));
    return claimed;
  });
}
