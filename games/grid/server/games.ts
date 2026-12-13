import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Knex } from 'knex';
import { db } from '../../../server/src/db/knex';
import { HttpError } from '../../../server/src/middleware/common';
import { fingerprint, lockRow, onCommit, transaction } from '../../../server/src/db/transaction';
import { invalidateGridPersonalStats } from './stats';
import { cached } from '../../../server/src/services/queryCache';
import type { SoloVariantAdapter } from '../../../server/src/services/soloGames';
import { SINGLE_GAME_TTL_SECONDS } from '../../../server/src/services/singleGameStore';
import { withKeyLock } from '../../../server/src/services/keyLock';
import { getPublicPlayerList, onPlayerListChanged } from '../../../server/src/services/playerCache';
import { buildRoster, onEditionActivated, readEdition, type FrozenRoster } from './catalog';
import { hasRosterPlayer, readCatalogVersion } from './playerList';
import {
  deleteGridPracticeGame,
  readGridPracticeGame,
  readGridPracticeSlot,
  saveGridPracticeGame,
  type GridPracticeState,
} from './practiceStore';
import {
  dayAt,
  gameSlot,
  type Difficulty,
  finalMoves,
  generate,
  type Group,
  headerKey,
  signature,
  type BoardRow,
  type Move,
  type Puzzle,
} from './rules';

export const difficultySchema = z.enum(['beginner', 'normal']).default('normal');
export const modeSchema = z.enum(['practice', 'daily']);
const submit = z
  .object({
    cell: z.number().int().min(0).max(8),
    playerId: z.number().int().positive(),
    requestId: z.uuid(),
    version: z.number().int().nonnegative(),
  })
  .strict();
const finish = z.object({ requestId: z.uuid(), version: z.number().int().nonnegative() }).strict();
const restart = z.object({ action: z.literal('restart'), version: z.number().int().nonnegative() }).strict();
const deadline = () => Date.now() + SINGLE_GAME_TTL_SECONDS * 1000;
const released = { slot: null, expires_at: null, left_at: null };
const overdue = (row: BoardRow) => row.expires_at != null && Number(row.expires_at) <= Date.now();
export function expireGridPractice(k: Knex) {
  return k('grid_games').where({ mode: 'practice', finished: false }).where('expires_at', '<=', Date.now())
    .update(released);
}
export async function expire(k: Knex) {
  await k('grid_games')
    .where({ mode: 'daily', finished: false })
    .where('day', '<', dayAt())
    .update({ finished: true, version: k.raw('version + 1') });
}
const MAX_MOVES_PER_GAME = 50;
const ROSTER_CACHE_MAX = 6;
const BUILT_ROSTER_CACHE_MAX = 8;
const BUILT_ROSTER_TTL_MS = 60_000;
const PERSISTED_ROSTER_MAX = 64;
const puzzleCache = new Map<string, { puzzle: Puzzle; roster: string }>();
const rosterCache = new Map<string, FrozenRoster>();
const builtRosterCache = new Map<
  string,
  { frozen: FrozenRoster; pool: Group[]; rosterHash: string; cachedAt: number; expiresAt: number }
>();
const persistedRosters = new Set<string>();

onPlayerListChanged(() => {
  builtRosterCache.clear();
});
onEditionActivated(() => {
  builtRosterCache.clear();
});

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, max: number): V {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value!);
  return value;
}

function markPersistedRoster(hash: string): void {
  persistedRosters.delete(hash);
  persistedRosters.add(hash);
  while (persistedRosters.size > PERSISTED_ROSTER_MAX) {
    persistedRosters.delete(persistedRosters.values().next().value!);
  }
}

async function cachedRoster(k: Knex, version: string | null, difficulty: Difficulty) {
  if (k !== db) {
    const { frozen, pool } = await buildRoster(k, await readEdition(k, version), difficulty);
    return { frozen, pool, rosterHash: fingerprint(frozen) };
  }
  const now = Date.now();
  const playersVersion = (await getPublicPlayerList()).version;
  const ratingCutoff = new Date(now - 120 * 86400000).toISOString().slice(0, 10);
  const key = `${version ?? ''}:${difficulty}:${playersVersion}:${dayAt(now)}:${ratingCutoff}`;
  const hit = builtRosterCache.get(key);
  if (hit && now >= hit.cachedAt && now < hit.expiresAt) {
    return touchLru(builtRosterCache, key, hit, BUILT_ROSTER_CACHE_MAX);
  }
  const { frozen, pool } = await buildRoster(k, await readEdition(k, version), difficulty);
  const entry = {
    frozen,
    pool,
    rosterHash: fingerprint(frozen),
    cachedAt: now,
    expiresAt: now + BUILT_ROSTER_TTL_MS,
  };
  return touchLru(builtRosterCache, key, entry, BUILT_ROSTER_CACHE_MAX);
}

async function puzzleData(k: Knex, id: string) {
  const hit = puzzleCache.get(id);
  if (hit) return touchLru(puzzleCache, id, hit, 128);
  const result = await k('grid_puzzles').where({ id }).first('payload', 'roster');
  if (!result) throw new HttpError(404, 'GAME_NOT_FOUND');
  const data = { puzzle: JSON.parse(result.payload) as Puzzle, roster: result.roster as string };
  if (k === db) touchLru(puzzleCache, id, data, 128);
  return data;
}
async function frozenRoster(k: Knex, hash: string): Promise<FrozenRoster> {
  const hit = rosterCache.get(hash);
  if (hit) return touchLru(rosterCache, hash, hit, ROSTER_CACHE_MAX);
  const row = await k('grid_rosters').where({ hash }).first('payload');
  if (!row) throw new HttpError(404, 'GAME_NOT_FOUND');
  const parsed: FrozenRoster = JSON.parse(row.payload);
  if (k === db) touchLru(rosterCache, hash, parsed, ROSTER_CACHE_MAX);
  return parsed;
}
async function readOwnerGame(id: string, owner: string): Promise<BoardRow> {
  const row = await db('grid_games').where({ id, owner }).first();
  if (!row || overdue(row) || (row.slot === null && (row.mode === 'daily' || !row.finished)))
    throw new HttpError(404, 'GAME_NOT_FOUND');
  if (!row.finished && row.day && row.day < dayAt()) {
    return { ...row, finished: true, version: row.version + 1 };
  }
  return row;
}
async function ownerGame(k: Knex.Transaction, id: string, owner: string): Promise<BoardRow> {
  const row = await lockRow(k, 'grid_games', { id, owner });
  if (!row || overdue(row) || (row.slot === null && (row.mode === 'daily' || !row.finished)))
    throw new HttpError(404, 'GAME_NOT_FOUND');
  if (!row.finished && row.day && row.day < dayAt()) {
    row.finished = true;
    row.version++;
    await k('grid_games').where({ id }).update({ finished: true, version: row.version });
  }
  return row;
}
function view(row: BoardRow, puzzle: Puzzle, roster: string) {
  const moves: Move[] = JSON.parse(row.moves);
  return {
    gameId: row.id,
    variant: 'grid',
    mode: row.mode,
    difficulty: row.difficulty,
    day: row.day,
    headers: puzzle.headers,
    rule: puzzle.rule,
    version: row.version,
    rosterVersion: roster,
    guessCount: moves.length,
    score: row.score,
    finished: Boolean(row.finished),
    expiresAt: row.expires_at == null ? null : Number(row.expires_at),
    cells: finalMoves(moves).map((m) => (m ? { playerId: m.playerId, correct: m.correct } : null)),
    ...(row.finished ? {
      answers: puzzle.answers,
      guesses: moves.map(({ cell, playerId, correct }) => ({ cell, playerId, correct })),
    } : {}),
  };
}
function practiceView(state: GridPracticeState, finished = false) {
  return {
    gameId: state.id,
    variant: 'grid',
    mode: 'practice' as const,
    difficulty: state.difficulty,
    day: null,
    headers: state.puzzle.headers,
    rule: state.puzzle.rule,
    version: state.version,
    rosterVersion: state.roster,
    guessCount: state.moves.length,
    score: state.score,
    finished,
    expiresAt: finished ? null : state.expiresAt,
    cells: finalMoves(state.moves).map((m) => (m ? { playerId: m.playerId, correct: m.correct } : null)),
    ...(finished
      ? {
          answers: state.puzzle.answers,
          guesses: state.moves.map(({ cell, playerId, correct }) => ({ cell, playerId, correct })),
        }
      : {}),
  };
}
type PreparedPuzzle = {
  id: string;
  puzzle: Puzzle;
  roster: string;
  frozen: FrozenRoster;
};

async function ensurePersistedRoster(hash: string, frozen: FrozenRoster): Promise<void> {
  if (persistedRosters.has(hash)) {
    markPersistedRoster(hash);
    return;
  }
  await db('grid_rosters')
    .insert({ hash, payload: JSON.stringify(frozen) })
    .onConflict('hash')
    .ignore();
  markPersistedRoster(hash);
}

async function createPracticeGame(
  owner: string,
  difficulty: Difficulty,
  precomputed?: PreparedPuzzle,
): Promise<GridPracticeState> {
  let prepared = precomputed;
  if (!prepared) {
    const version = await readCatalogVersion();
    prepared = await preparePuzzle(db, version, null, difficulty, owner);
    await ensurePersistedRoster(prepared.roster, prepared.frozen);
  }
  const now = Date.now();
  const state: GridPracticeState = {
    id: randomUUID(),
    owner,
    difficulty,
    puzzleId: prepared.id,
    puzzle: prepared.puzzle,
    roster: prepared.roster,
    moves: [],
    score: 0,
    version: 0,
    createdAt: now,
    expiresAt: deadline(),
    leftAt: null,
  };
  await saveGridPracticeGame(state, { updateSlot: true });
  return state;
}

async function settlePracticeGame(state: GridPracticeState): Promise<void> {
  await transaction(async (k) => {
    await k('grid_puzzles')
      .insert({
        id: state.puzzleId,
        roster: state.roster,
        day: null,
        difficulty: state.difficulty,
        payload: JSON.stringify(state.puzzle),
      })
      .onConflict('id')
      .ignore();
    await k('grid_games')
      .insert({
        id: state.id,
        owner: state.owner,
        mode: 'practice',
        slot: null,
        difficulty: state.difficulty,
        day: null,
        puzzle: state.puzzleId,
        version: state.version,
        moves: JSON.stringify(state.moves),
        score: state.score,
        finished: true,
        expires_at: null,
        left_at: null,
        created_at: state.createdAt,
      })
      .onConflict('id')
      .ignore();
    const data = { puzzle: state.puzzle, roster: state.roster };
    onCommit(k, () => {
      touchLru(puzzleCache, state.puzzleId, data, 128);
      invalidateGridPersonalStats(state.owner);
    });
  });
}

async function loadReplacementView(replacementId: string, owner: string) {
  const rep = await readGridPracticeGame(replacementId);
  if (rep && rep.owner === owner) {
    if (rep.closed || rep.expiresAt <= Date.now()) {
      throw new HttpError(404, 'GAME_NOT_FOUND');
    }
    return practiceView(rep);
  }
  const row = await readOwnerGame(replacementId, owner);
  const { puzzle, roster } = await puzzleData(db, row.puzzle);
  return view(row, puzzle, roster);
}

async function preparePuzzle(
  k: Knex,
  version: string | null,
  day: string | null,
  difficulty: Difficulty,
  owner?: string,
): Promise<PreparedPuzzle> {
  const { frozen, pool, rosterHash: roster } = await cachedRoster(k, version, difficulty);
  const recent = await k('grid_puzzles as p')
    .where('p.difficulty', difficulty)
    .modify((q) => {
      if (day) q.whereNotNull('p.day').orderBy('p.day', 'desc');
      else
        q.join('grid_games as g', 'g.puzzle', 'p.id')
          .where({ 'g.owner': owner, 'g.mode': 'practice' })
          .orderBy('g.created_at', 'desc');
    })
    .limit(6)
    .select('p.payload');
  const puzzle = generate(
    pool,
    version,
    recent.map((r: { payload: string }) => signature(JSON.parse(r.payload).headers)),
  );
  const id = fingerprint([day, difficulty, roster, puzzle]);
  return { id, puzzle, roster, frozen };
}

async function persistPreparedPuzzle(
  k: Knex.Transaction,
  prepared: PreparedPuzzle,
  day: string | null,
  difficulty: Difficulty,
): Promise<{ id: string; puzzle: Puzzle; roster: string }> {
  if (!persistedRosters.has(prepared.roster)) {
    await k('grid_rosters')
      .insert({ hash: prepared.roster, payload: JSON.stringify(prepared.frozen) })
      .onConflict('hash')
      .ignore();
    onCommit(k, () => markPersistedRoster(prepared.roster));
  } else {
    markPersistedRoster(prepared.roster);
  }
  if (day) {
    await k('grid_puzzles')
      .insert({ id: prepared.id, roster: prepared.roster, day, difficulty, payload: JSON.stringify(prepared.puzzle) })
      .onConflict(['day', 'difficulty'])
      .ignore();
    const row = await k('grid_puzzles').where({ day, difficulty }).first('id', 'payload', 'roster');
    if (row) {
      const data = { puzzle: JSON.parse(row.payload) as Puzzle, roster: row.roster as string };
      onCommit(k, () => touchLru(puzzleCache, row.id, data, 128));
      return { id: row.id, ...data };
    }
  } else {
    await k('grid_puzzles')
      .insert({ id: prepared.id, roster: prepared.roster, day: null, difficulty, payload: JSON.stringify(prepared.puzzle) })
      .onConflict('id')
      .ignore();
  }
  const data = { puzzle: prepared.puzzle, roster: prepared.roster };
  onCommit(k, () => touchLru(puzzleCache, prepared.id, data, 128));
  return { id: prepared.id, ...data };
}

async function insertGame(
  k: Knex.Transaction,
  mode: 'practice' | 'daily',
  owner: string,
  slot: string,
  difficulty: Difficulty,
  day: string | null,
  resolved: { id: string; puzzle: Puzzle; roster: string },
) {
  const id = randomUUID();
  const created_at = Date.now();
  const expires_at = mode === 'practice' ? deadline() : null;
  const newRow: BoardRow = {
    id,
    owner,
    mode,
    difficulty,
    day,
    puzzle: resolved.id,
    version: 0,
    moves: '[]',
    score: 0,
    finished: false,
    expires_at,
  };
  await k('grid_games').insert({
    id,
    owner,
    mode,
    slot,
    difficulty,
    day,
    puzzle: resolved.id,
    version: 0,
    moves: '[]',
    score: 0,
    finished: false,
    expires_at,
    created_at,
  });
  return view(newRow, resolved.puzzle, resolved.roster);
}

export async function prepareDaily(now: number) {
  const version = await readCatalogVersion();
  if (!version) return;
  const day = dayAt(now);
  for (const difficulty of ['beginner', 'normal'] as const) {
    const exists = await db('grid_puzzles').where({ day, difficulty }).first('id');
    if (exists) continue;
    const prepared = await preparePuzzle(db, version, day, difficulty);
    await transaction((k) => persistPreparedPuzzle(k, prepared, day, difficulty));
  }
  await expire(db);
}

export const gridSolo: SoloVariantAdapter = {
  owns: async (id, owner) => {
    const practice = await readGridPracticeGame(id);
    if (practice && practice.owner === owner.key && !practice.closed && practice.expiresAt > Date.now()) {
      return true;
    }
    return Boolean(await db('grid_games').where({ id, owner: owner.key }).first('id'));
  },
  start: async (ctx, mode, options) => {
    const level = difficultySchema.safeParse(options.difficulty);
    if (!level.success) throw new HttpError(400, 'VALIDATION_FAILED');
    if (!modeSchema.safeParse(mode).success) throw new HttpError(400, 'VALIDATION_FAILED');
    const difficulty = level.data;
    const gameMode = mode as 'daily' | 'practice';
    const owner = ctx.owner.key;

    if (gameMode === 'practice') {
      const slot = gameSlot(owner, 'practice', null, difficulty);
      let prepared: PreparedPuzzle | undefined;
      const preSlotId = await readGridPracticeSlot(owner, difficulty);
      const preActive = preSlotId ? await readGridPracticeGame(preSlotId) : null;
      const hasRedisActive = Boolean(
        preActive && preActive.owner === owner && !preActive.closed && preActive.expiresAt > Date.now(),
      );
      if (!hasRedisActive) {
        const legacyPre = await db('grid_games').where({ slot }).first('id', 'expires_at');
        if (!legacyPre || overdue(legacyPre)) {
          const version = await readCatalogVersion();
          prepared = await preparePuzzle(db, version, null, difficulty, owner);
          await ensurePersistedRoster(prepared.roster, prepared.frozen);
        }
      }

      return withKeyLock(`grid:practice:${owner}`, async () => {
        const slotId = await readGridPracticeSlot(owner, difficulty);
        if (slotId) {
          const active = await readGridPracticeGame(slotId);
          if (active && active.owner === owner && !active.closed && active.expiresAt > Date.now()) {
            if (active.leftAt != null) {
              active.leftAt = null;
              active.expiresAt = deadline();
              await saveGridPracticeGame(active, { updateSlot: true });
            }
            return practiceView(active);
          }
          if (active && !active.closed && active.expiresAt <= Date.now()) {
            await deleteGridPracticeGame(active);
          }
        }

        // Rolling-upgrade compatibility: resume any legacy in-flight SQL practice row.
        const legacyPre = await db('grid_games').where({ slot }).first('id', 'expires_at');
        if (legacyPre && !overdue(legacyPre)) {
          const resumed = await transaction(async (k) => {
            const existing = await lockRow(k, 'grid_games', { slot });
            if (existing && !overdue(existing)) {
              if (existing.left_at != null) {
                existing.left_at = null;
                existing.expires_at = deadline();
                await k('grid_games')
                  .where({ id: existing.id })
                  .update({ left_at: null, expires_at: existing.expires_at });
              }
              const { puzzle, roster } = await puzzleData(k, existing.puzzle);
              return view(existing, puzzle, roster);
            }
            if (existing) await k('grid_games').where({ id: existing.id }).update(released);
            return null;
          });
          if (resumed) return resumed;
        } else if (legacyPre) {
          await db('grid_games').where({ id: legacyPre.id }).update(released);
        }

        const created = await createPracticeGame(owner, difficulty, prepared);
        return practiceView(created);
      });
    }

    const day = dayAt();
    const slot = gameSlot(owner, gameMode, day, difficulty);

    // Pre-read active slot and generate any needed puzzle outside the write transaction.
    const existingPre = await db('grid_games').where({ slot }).first('id', 'expires_at');
    let preResolved: { id: string; puzzle: Puzzle; roster: string } | undefined;
    let prepared: PreparedPuzzle | undefined;
    if (!existingPre || overdue(existingPre)) {
      const dp = await db('grid_puzzles').where({ day, difficulty }).first('id', 'payload', 'roster');
      if (dp) {
        const data = { puzzle: JSON.parse(dp.payload) as Puzzle, roster: dp.roster as string };
        touchLru(puzzleCache, dp.id, data, 128);
        preResolved = { id: dp.id, ...data };
      }
      if (!preResolved) {
        const version = await readCatalogVersion();
        prepared = await preparePuzzle(db, version, day, difficulty, owner);
      }
    }

    return transaction(async (k) => {
      const existing = await lockRow(k, 'grid_games', { slot });
      if (existing && !overdue(existing)) {
        const { puzzle, roster } = await puzzleData(k, existing.puzzle);
        return view(existing, puzzle, roster);
      }
      if (existing) await k('grid_games').where({ id: existing.id }).update(released);
      let resolved = preResolved;
      if (!resolved) {
        if (!prepared) {
          const dp = await k('grid_puzzles').where({ day, difficulty }).first('id', 'payload', 'roster');
          if (dp) resolved = { id: dp.id, puzzle: JSON.parse(dp.payload) as Puzzle, roster: dp.roster as string };
          if (!resolved) {
            const version = await readCatalogVersion(k);
            prepared = await preparePuzzle(k, version, day, difficulty, owner);
          }
        }
        if (!resolved && prepared) resolved = await persistPreparedPuzzle(k, prepared, day, difficulty);
      }
      return insertGame(k, gameMode, owner, slot, difficulty, day, resolved!);
    });
  },
  state: async (ctx, id) => {
    const owner = ctx.owner.key;
    const practice = await readGridPracticeGame(id);
    if (practice && practice.owner === owner) {
      if (practice.closed || practice.expiresAt <= Date.now()) {
        throw new HttpError(404, 'GAME_NOT_FOUND');
      }
      return practiceView(practice);
    }
    const row = await readOwnerGame(id, owner);
    const { puzzle, roster } = await puzzleData(db, row.puzzle);
    return view(row, puzzle, roster);
  },
  exit: async (ctx, id) => {
    const owner = ctx.owner.key;
    const handled = await withKeyLock(`grid:practice:${owner}`, async () => {
      const practice = await readGridPracticeGame(id);
      if (!practice || practice.owner !== owner) return false;
      if (practice.closed || practice.expiresAt <= Date.now()) {
        throw new HttpError(404, 'GAME_NOT_FOUND');
      }
      if (practice.leftAt == null) {
        practice.leftAt = Date.now();
        practice.expiresAt = deadline();
        await saveGridPracticeGame(practice, { updateSlot: true });
      }
      return true;
    });
    if (handled) return;
    await transaction(async (k) => {
      const row = await ownerGame(k, id, owner);
      if (!row.finished && row.mode === 'practice')
        await k('grid_games').where({ id }).whereNull('left_at').update({ left_at: Date.now(), expires_at: deadline() });
    });
  },
  command: async (ctx, id, input) => {
    const parsed = restart.safeParse(input);
    if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
    const owner = ctx.owner.key;

    let prepared: PreparedPuzzle | undefined;
    let preparedDifficulty: Difficulty | undefined;
    const prePractice = await readGridPracticeGame(id);
    if (prePractice && prePractice.owner === owner) {
      if (prePractice.replacementId) {
        return loadReplacementView(prePractice.replacementId, owner);
      }
      if (prePractice.closed || prePractice.expiresAt <= Date.now()) {
        throw new HttpError(404, 'GAME_NOT_FOUND');
      }
      if (prePractice.version !== parsed.data.version) {
        throw new HttpError(409, 'STALE_ROUND');
      }
      preparedDifficulty = prePractice.difficulty;
    } else {
      const pre = await db('grid_games').where({ id, owner }).first();
      if (!pre || overdue(pre)) throw new HttpError(404, 'GAME_NOT_FOUND');
      if (pre.mode !== 'practice') throw new HttpError(409, 'GAME_VARIANT_UNAVAILABLE');
      if (pre.replacement_id) {
        return loadReplacementView(pre.replacement_id, owner);
      }
      if (!pre.finished && !pre.slot) throw new HttpError(404, 'GAME_NOT_FOUND');
      if (pre.version !== parsed.data.version) throw new HttpError(409, 'STALE_ROUND');
      preparedDifficulty = pre.difficulty as Difficulty;
    }

    if (preparedDifficulty) {
      const version = await readCatalogVersion();
      prepared = await preparePuzzle(db, version, null, preparedDifficulty, owner);
      await ensurePersistedRoster(prepared.roster, prepared.frozen);
    }

    return withKeyLock(`grid:practice:${owner}`, async () => {
      const practice = await readGridPracticeGame(id);
      if (practice && practice.owner === owner) {
        if (practice.replacementId) {
          return loadReplacementView(practice.replacementId, owner);
        }
        if (practice.closed || practice.expiresAt <= Date.now()) {
          throw new HttpError(404, 'GAME_NOT_FOUND');
        }
        if (practice.version !== parsed.data.version) {
          throw new HttpError(409, 'STALE_ROUND');
        }
        const next = await createPracticeGame(
          owner,
          practice.difficulty,
          preparedDifficulty === practice.difficulty ? prepared : undefined,
        );
        practice.closed = true;
        practice.replacementId = next.id;
        await saveGridPracticeGame(practice, { updateSlot: false });
        return practiceView(next);
      }

      const pre = await db('grid_games').where({ id, owner }).first();
      if (!pre || overdue(pre)) throw new HttpError(404, 'GAME_NOT_FOUND');
      if (pre.mode !== 'practice') throw new HttpError(409, 'GAME_VARIANT_UNAVAILABLE');
      if (pre.replacement_id) {
        return loadReplacementView(pre.replacement_id, owner);
      }
      if (!pre.finished && !pre.slot) throw new HttpError(404, 'GAME_NOT_FOUND');
      if (pre.version !== parsed.data.version) throw new HttpError(409, 'STALE_ROUND');

      const difficulty = pre.difficulty as Difficulty;
      if (pre.finished) {
        const slotId = await readGridPracticeSlot(owner, difficulty);
        let next: GridPracticeState | null = null;
        if (slotId) {
          const active = await readGridPracticeGame(slotId);
          if (active && active.owner === owner && !active.closed && active.expiresAt > Date.now()) {
            if (active.leftAt != null) {
              active.leftAt = null;
              active.expiresAt = deadline();
              await saveGridPracticeGame(active, { updateSlot: true });
            }
            next = active;
          }
        }
        if (!next) {
          next = await createPracticeGame(
            owner,
            difficulty,
            preparedDifficulty === difficulty ? prepared : undefined,
          );
        }
        await db('grid_games').where({ id, owner }).update({ replacement_id: next.id });
        return practiceView(next);
      }

      await transaction(async (k) => {
        const row = await lockRow(k, 'grid_games', { id, owner });
        if (!row || overdue(row)) throw new HttpError(404, 'GAME_NOT_FOUND');
        if (row.mode !== 'practice') throw new HttpError(409, 'GAME_VARIANT_UNAVAILABLE');
        if (!row.finished && !row.slot) throw new HttpError(404, 'GAME_NOT_FOUND');
        if (row.version !== parsed.data.version) throw new HttpError(409, 'STALE_ROUND');
        await k('grid_games').where({ id }).update(released);
      });
      const next = await createPracticeGame(
        owner,
        difficulty,
        preparedDifficulty === difficulty ? prepared : undefined,
      );
      await db('grid_games').where({ id, owner }).update({ replacement_id: next.id });
      return practiceView(next);
    });
  },
  guess: async (ctx, id, input) => {
    const parsed = submit.safeParse(input);
    if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
    const body = parsed.data;
    const owner = ctx.owner.key;

    const practiceResult = await withKeyLock(`grid:practice:${owner}`, async () => {
      const practice = await readGridPracticeGame(id);
      if (!practice || practice.owner !== owner) return null;
      if (practice.closed || practice.expiresAt <= Date.now()) {
        throw new HttpError(404, 'GAME_NOT_FOUND');
      }
      const duplicate = practice.moves.find((m) => m.requestId === body.requestId);
      if (duplicate && (duplicate.cell !== body.cell || duplicate.playerId !== body.playerId)) {
        throw new HttpError(409, 'STALE_ROUND');
      }
      if (duplicate) return practiceView(practice);
      if (practice.version !== body.version || finalMoves(practice.moves)[body.cell]?.correct) {
        throw new HttpError(409, 'STALE_ROUND');
      }
      if (practice.moves.length >= MAX_MOVES_PER_GAME) {
        throw new HttpError(409, 'MAX_GUESSES_REACHED');
      }
      if (!(await hasRosterPlayer(db, practice.roster, body.playerId))) {
        throw new HttpError(400, 'VALIDATION_FAILED');
      }
      const correct = practice.puzzle.answers[body.cell].includes(body.playerId);
      practice.moves.push({
        cell: body.cell,
        playerId: body.playerId,
        requestId: body.requestId,
        correct,
      });
      practice.score += Number(correct);
      practice.version++;
      const finished = practice.score === practice.puzzle.answers.length;
      if (!finished) {
        practice.leftAt = null;
        practice.expiresAt = deadline();
        await saveGridPracticeGame(practice, { updateSlot: true });
        return practiceView(practice, false);
      }
      await settlePracticeGame(practice);
      await deleteGridPracticeGame(practice);
      return practiceView(practice, true);
    });
    if (practiceResult) return practiceResult;

    return transaction(async (k) => {
      const row = await ownerGame(k, id, owner);
      const { puzzle, roster } = await puzzleData(k, row.puzzle),
        moves: Move[] = JSON.parse(row.moves);
      const duplicate = moves.find((m) => m.requestId === body.requestId);
      if (duplicate && (duplicate.cell !== body.cell || duplicate.playerId !== body.playerId))
        throw new HttpError(409, 'STALE_ROUND');
      if (duplicate || row.finished) return view(row, puzzle, roster);
      if (row.version !== body.version || finalMoves(moves)[body.cell]?.correct)
        throw new HttpError(409, 'STALE_ROUND');
      if (moves.length >= MAX_MOVES_PER_GAME) throw new HttpError(409, 'MAX_GUESSES_REACHED');
      if (!(await hasRosterPlayer(k, roster, body.playerId))) throw new HttpError(400, 'VALIDATION_FAILED');
      const correct = puzzle.answers[body.cell].includes(body.playerId);
      moves.push({ cell: body.cell, playerId: body.playerId, requestId: body.requestId, correct });
      row.moves = JSON.stringify(moves);
      row.score += Number(correct);
      row.version++;
      row.finished = row.score === puzzle.answers.length;
      row.expires_at = row.mode === 'practice' && !row.finished ? deadline() : null;
      await k('grid_games')
        .where({ id })
        .update({
          moves: row.moves,
          score: row.score,
          version: row.version,
          finished: row.finished,
          expires_at: row.expires_at,
          left_at: null,
          ...(row.finished && row.mode === 'practice' ? { slot: null } : {}),
        });
      if (row.finished) onCommit(k, () => invalidateGridPersonalStats(owner));
      return view(row, puzzle, roster);
    });
  },
  giveup: async (ctx, id, input) => {
    const parsed = finish.safeParse(input);
    if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
    const owner = ctx.owner.key;

    const practiceResult = await withKeyLock(`grid:practice:${owner}`, async () => {
      const practice = await readGridPracticeGame(id);
      if (!practice || practice.owner !== owner) return null;
      if (practice.closed || practice.expiresAt <= Date.now()) {
        throw new HttpError(404, 'GAME_NOT_FOUND');
      }
      if (practice.version !== parsed.data.version) {
        throw new HttpError(409, 'STALE_ROUND');
      }
      practice.version += 1;
      await settlePracticeGame(practice);
      await deleteGridPracticeGame(practice);
      return practiceView(practice, true);
    });
    if (practiceResult) return practiceResult;

    return transaction(async (k) => {
      const row = await ownerGame(k, id, owner);
      if (!row.finished) {
        if (row.version !== parsed.data.version) throw new HttpError(409, 'STALE_ROUND');
        row.finished = true;
        row.version += 1;
        if (row.mode === 'practice') {
          row.expires_at = null;
        }
        await k('grid_games')
          .where({ id })
          .update({
            finished: true,
            version: row.version,
            ...(row.mode === 'practice' ? released : {}),
          });
        onCommit(k, () => invalidateGridPersonalStats(owner));
      }
      const { puzzle, roster } = await puzzleData(k, row.puzzle);
      return view(row, puzzle, roster);
    });
  },
};
export async function archive(day: string, owner: string, difficulty: Difficulty = 'normal') {
  if (day >= dayAt() || day < dayAt(Date.now() - 6 * 86400000)) throw new HttpError(404, 'NOT_FOUND');
  const found = await db('grid_puzzles').where({ day, difficulty }).first('id', 'payload', 'roster');
  if (!found) throw new HttpError(404, 'NOT_FOUND');
  const puzzle = JSON.parse(found.payload) as Puzzle;
  const roster = found.roster as string;
  touchLru(puzzleCache, found.id, { puzzle, roster }, 128);
  const row = await db('grid_games').where({ day, owner, difficulty }).whereNotNull('slot').first();
  return view(
    row
      ? { ...row, finished: true }
      : {
          id: '',
          owner,
          mode: 'daily',
          difficulty,
          day,
          puzzle: found.id,
          moves: '[]',
          score: 0,
          version: 0,
          finished: true,
        },
    puzzle,
    roster,
  );
}
export async function detail(
  owner: string,
  cell: number,
  selector: { day: string; difficulty?: Difficulty } | { id: string },
) {
  let day: string | null, difficulty: Difficulty, puzzle: Puzzle, roster: string;
  if ('id' in selector) {
    const practice = await readGridPracticeGame(selector.id);
    if (practice && practice.owner === owner) {
      if (practice.closed || practice.expiresAt <= Date.now()) {
        throw new HttpError(404, 'GAME_NOT_FOUND');
      }
      throw new HttpError(409, 'GAME_NOT_FINISHED');
    }
    const row = await readOwnerGame(selector.id, owner);
    if (!row.finished) throw new HttpError(409, 'GAME_NOT_FINISHED');
    day = row.day;
    difficulty = row.difficulty;
    ({ puzzle, roster } = await puzzleData(db, row.puzzle));
  } else {
    day = selector.day;
    difficulty = selector.difficulty ?? 'normal';
    if (day >= dayAt() || day < dayAt(Date.now() - 6 * 86400000)) throw new HttpError(404, 'NOT_FOUND');
    const p = await db('grid_puzzles').where({ day, difficulty }).first('id', 'payload', 'roster');
    if (!p) throw new HttpError(404, 'NOT_FOUND');
    puzzle = JSON.parse(p.payload) as Puzzle;
    roster = p.roster as string;
    touchLru(puzzleCache, p.id, { puzzle, roster }, 128);
  }
  const { groups } = await frozenRoster(db, roster);
  const distribution = day ? await dailyDistribution(day, difficulty) : null;
  const counts = distribution?.picks[cell] ?? {};
  const cols = [cell % 3, 3 + Math.floor(cell / 3)];
  return {
    total: distribution?.total ?? null,
    correct: distribution?.correct[cell] ?? null,
    answers: puzzle.answers[cell]
      .map((playerId) => ({
        playerId,
        count: counts[playerId] ?? 0,
        reasons: cols.map((i) => groups[headerKey(puzzle.headers[i])][playerId]),
      }))
      .sort((a, b) => b.count - a.count || a.playerId - b.playerId),
  };
}
export async function dailyDistribution(day: string, difficulty: Difficulty = 'normal') {
  const today = dayAt();
  const ttl = day < today ? 86400 : 30;
  return cached(`grid:dist:${day}:${difficulty}`, ttl, async () => {
    const rows = await db('grid_games')
      .where({ day, difficulty })
      .whereNotNull('slot')
      .modify((q) => {
        if (day >= today) q.where({ finished: true });
      })
      .select('score', 'moves');
    const scores = Array<number>(10).fill(0),
      correct = Array<number>(9).fill(0),
      picks = Array.from({ length: 9 }, () => ({}) as Record<number, number>);
    for (const row of rows) {
      scores[row.score]++;
      finalMoves(JSON.parse(row.moves)).forEach((m, i) => {
        if (m) {
          picks[i][m.playerId] = (picks[i][m.playerId] ?? 0) + 1;
          if (m.correct) correct[i]++;
        }
      });
    }
    return { total: rows.length, scores, correct, picks };
  }, { localTtlMs: 10_000, staleSeconds: day < today ? 3600 : 120 });
}
export { summary } from './stats';
