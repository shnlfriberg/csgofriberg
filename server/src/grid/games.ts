import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Knex } from 'knex';
import { db } from '../db/knex';
import { HttpError } from '../middleware/common';
import { fingerprint, lockRow, transaction } from '../card-link/transaction';
import type { SoloVariantAdapter } from '../services/soloGames';
import { SINGLE_GAME_TTL_SECONDS } from '../services/singleGameStore';
import { buildRoster, readEdition, type FrozenRoster } from './catalog';
import {
  dayAt,
  gameSlot,
  type Difficulty,
  finalMoves,
  generate,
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
let latestPortraits: { version: string; byId: Map<number, string> } | undefined;
async function puzzleData(k: Knex, id: string) {
  const result = await k('grid_puzzles as p')
    .join('grid_rosters as r', 'p.roster', 'r.hash')
    .join('grid_catalog as c', (join) => join.onVal('c.id', '=', 1))
    .where('p.id', id)
    .first('p.payload as puzzle', 'r.payload as roster', 'c.version');
  if (!result) throw new HttpError(404, 'GAME_NOT_FOUND');
  const puzzle: Puzzle = JSON.parse(result.puzzle);
  const roster: FrozenRoster = JSON.parse(result.roster);
  if (result.version && result.version !== puzzle.edition && roster.people.some((p) => !p.portrait)) {
    let portraits = latestPortraits;
    if (!portraits || portraits.version !== result.version) {
      const edition = await readEdition(k, result.version);
      const byId = new Map<number, string>();
      for (const p of edition.players) if (p.portrait) byId.set(p.id, p.portrait);
      portraits = latestPortraits = { version: result.version, byId };
    }
    // Historical answers and membership stay frozen. Supply missing artwork only on the read path.
    for (const p of roster.people) {
      const image = portraits.byId.get(p.id);
      if (!p.portrait && image) p.portrait = image;
    }
  }
  return { puzzle, roster };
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
function view(row: BoardRow, puzzle: Puzzle, roster: FrozenRoster) {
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
    people: roster.people,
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
async function current(k: Knex.Transaction, id: string, owner: string) {
  const row = await ownerGame(k, id, owner);
  const { puzzle, roster } = await puzzleData(k, row.puzzle);
  return view(row, puzzle, roster);
}
async function start(k: Knex.Transaction, mode: 'practice' | 'daily', owner: string, difficulty: Difficulty, catalogVersion: string | null) {
  const day = mode === 'daily' ? dayAt() : null,
    slot = gameSlot(owner, mode, day, difficulty);
  const existing = await lockRow(k, 'grid_games', { slot });
  if (existing && !overdue(existing)) {
    if (mode === 'practice' && existing.left_at != null)
      await k('grid_games').where({ id: existing.id }).update({ left_at: null, expires_at: deadline() });
    return current(k, existing.id, owner);
  }
  if (existing) await k('grid_games').where({ id: existing.id }).update(released);
  const puzzleId = await resolvePuzzle(k, catalogVersion, day, difficulty, owner);
  const id = randomUUID();
  await k('grid_games').insert({
    id,
    owner,
    mode,
    slot,
    difficulty,
    day,
    puzzle: puzzleId,
    version: 0,
    moves: '[]',
    score: 0,
    finished: false,
    expires_at: mode === 'practice' ? deadline() : null,
    created_at: Date.now(),
  });
  return current(k, id, owner);
}
async function resolvePuzzle(
  k: Knex.Transaction,
  version: string | null,
  day: string | null,
  difficulty: Difficulty,
  owner?: string,
) {
  let puzzleId = day ? (await k('grid_puzzles').where({ day, difficulty }).first('id'))?.id : undefined;
  if (!puzzleId) {
    const { frozen, pool } = await buildRoster(k, await readEdition(k, version), difficulty);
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
    const hash = fingerprint(frozen);
    puzzleId = fingerprint([day, difficulty, hash, puzzle]);
    await k('grid_rosters')
      .insert({ hash, payload: JSON.stringify(frozen) })
      .onConflict('hash')
      .ignore();
    await k('grid_puzzles')
      .insert({ id: puzzleId, roster: hash, day, difficulty, payload: JSON.stringify(puzzle) })
      .onConflict('id')
      .ignore();
  }
  return puzzleId;
}
export function prepareDaily(now: number) {
  return transaction(async (k) => {
    const ptr = await lockRow(k, 'grid_catalog', { id: 1 });
    if (!ptr.version) return;
    const day = dayAt(now);
    for (const difficulty of ['beginner', 'normal'] as const)
      await resolvePuzzle(k, ptr.version, day, difficulty);
    await expire(k);
  });
}
export const gridSolo: SoloVariantAdapter = {
  owns: async (id, owner) => Boolean(await db('grid_games').where({ id, owner: owner.key }).first('id')),
  start: async (ctx, mode, options) => {
    const level = difficultySchema.safeParse(options.difficulty);
    if (!level.success) throw new HttpError(400, 'VALIDATION_FAILED');
    if (!modeSchema.safeParse(mode).success) throw new HttpError(400, 'VALIDATION_FAILED');
    return transaction(async (k) => {
      const catalog = await lockRow(k, 'grid_catalog', { id: 1 });
      return start(k, mode as 'daily' | 'practice', ctx.owner.key, level.data, catalog.version);
    });
  },
  state: (ctx, id) => transaction((k) => current(k, id, ctx.owner.key)),
  exit: async (ctx, id) => {
    await transaction(async (k) => {
      const row = await ownerGame(k, id, ctx.owner.key);
      if (!row.finished && row.mode === 'practice')
        await k('grid_games').where({ id }).whereNull('left_at').update({ left_at: Date.now(), expires_at: deadline() });
    });
  },
  command: (ctx, id, input) => transaction(async (k) => {
    const parsed = restart.safeParse(input);
    if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
    // Match the lock order used by starts and guest claims, including retries from another tab.
    const catalog = await lockRow(k, 'grid_catalog', { id: 1 });
    const owner = ctx.owner.key;
    const row = await lockRow(k, 'grid_games', { id, owner });
    if (!row || overdue(row)) throw new HttpError(404, 'GAME_NOT_FOUND');
    if (row.mode !== 'practice') throw new HttpError(409, 'GAME_VARIANT_UNAVAILABLE');
    if (row.replacement_id) return current(k, row.replacement_id, owner);
    if (!row.finished && !row.slot) throw new HttpError(404, 'GAME_NOT_FOUND');
    if (row.version !== parsed.data.version) throw new HttpError(409, 'STALE_ROUND');
    if (!row.finished) await k('grid_games').where({ id }).update(released);
    const next = await start(k, 'practice', owner, row.difficulty, catalog.version);
    await k('grid_games').where({ id }).update({ replacement_id: next.gameId });
    return next;
  }),
  guess: (ctx, id, input) =>
    transaction(async (k) => {
      const parsed = submit.safeParse(input);
      if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
      const body = parsed.data,
        row = await ownerGame(k, id, ctx.owner.key);
      const { puzzle, roster } = await puzzleData(k, row.puzzle),
        moves: Move[] = JSON.parse(row.moves);
      const duplicate = moves.find((m) => m.requestId === body.requestId);
      if (duplicate && (duplicate.cell !== body.cell || duplicate.playerId !== body.playerId))
        throw new HttpError(409, 'STALE_ROUND');
      if (duplicate || row.finished) return view(row, puzzle, roster);
      if (row.version !== body.version || finalMoves(moves)[body.cell]?.correct)
        throw new HttpError(409, 'STALE_ROUND');
      if (!roster.people.some((p) => p.id === body.playerId)) throw new HttpError(400, 'VALIDATION_FAILED');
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
      return view(row, puzzle, roster);
    }),
  giveup: (ctx, id, input) =>
    transaction(async (k) => {
      const parsed = finish.safeParse(input);
      if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
      const row = await ownerGame(k, id, ctx.owner.key);
      if (!row.finished) {
        if (row.version !== parsed.data.version) throw new HttpError(409, 'STALE_ROUND');
        await k('grid_games')
          .where({ id })
          .update({
            finished: true,
            version: row.version + 1,
            ...(row.mode === 'practice' ? released : {}),
          });
      }
      return current(k, id, ctx.owner.key);
    }),
};
export async function archive(day: string, owner: string, difficulty: Difficulty = 'normal') {
  if (day >= dayAt() || day < dayAt(Date.now() - 6 * 86400000)) throw new HttpError(404, 'NOT_FOUND');
  const found = await db('grid_puzzles').where({ day, difficulty }).first('id');
  if (!found) throw new HttpError(404, 'NOT_FOUND');
  const { puzzle, roster } = await puzzleData(db, found.id);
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
  let id: string, day: string | null, difficulty: Difficulty;
  if ('id' in selector) {
    const row = await transaction((k) => ownerGame(k, selector.id, owner));
    if (!row.finished) throw new HttpError(409, 'GAME_NOT_FINISHED');
    id = row.puzzle;
    day = row.day;
    difficulty = row.difficulty;
  } else {
    day = selector.day;
    difficulty = selector.difficulty ?? 'normal';
    if (day >= dayAt() || day < dayAt(Date.now() - 6 * 86400000)) throw new HttpError(404, 'NOT_FOUND');
    const p = await db('grid_puzzles').where({ day, difficulty }).first('id');
    if (!p) throw new HttpError(404, 'NOT_FOUND');
    id = p.id;
  }
  const { puzzle, roster } = await puzzleData(db, id);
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
        reasons: cols.map((i) => roster.groups[headerKey(puzzle.headers[i])][playerId]),
      }))
      .sort((a, b) => b.count - a.count || a.playerId - b.playerId),
  };
}
export async function dailyDistribution(day: string, difficulty: Difficulty = 'normal') {
  const rows = await db('grid_games')
    .where({ day, difficulty })
    .whereNotNull('slot')
    .modify((q) => {
      if (day >= dayAt()) q.where({ finished: true });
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
}
export { summary } from './stats';
