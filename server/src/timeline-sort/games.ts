import { z } from 'zod';
import { SINGLE_GAME_TTL_SECONDS } from '../services/singleGameStore';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../db/knex';
import { lockRow, onCommit, transaction } from '../card-link/transaction';
import { HttpError } from '../middleware/common';
import type { SoloVariantAdapter } from '../services/soloGames';
import { recordCareer } from './career';
import { requireNewGames } from './features';
import { newDeck } from './catalog';
import { difficulty, grade, handSize, submission, type Deck, type HandSize, type Mode } from './rules';
import { invalidateDailyBoard, invalidateTimelineSummary } from './stats';

export interface Owner {
  key: string;
  name: string;
  userId: number | null;
}
export type Scene = 'practice' | 'daily' | 'friend';
export const today = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
// These two original slot names already contain daily puzzles and resumable games.
export function slotMode(mode: Mode, hand: HandSize) {
  if ((mode === 'normal' && hand === 5) || (mode === 'hard' && hand === 7)) return mode;
  return mode + ':' + hand;
}
export function parseMode(value: unknown): Mode {
  const parsed = difficulty.safeParse(value);
  if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
  return parsed.data;
}
export function gameRow(
  owner: Owner,
  mode: Mode,
  scene: Scene,
  deck: Deck,
  slot: string | null,
  day: string | null,
  roomId: string | null,
) {
  return {
    id: randomUUID(),
    owner: owner.key,
    display_name: owner.name,
    user_id: owner.userId,
    mode,
    scene,
    deck: JSON.stringify(deck),
    size: deck.cards.length,
    slot,
    day,
    room_id: roomId,
    status: 'playing',
    created_at: Date.now(),
    expires_at: scene === 'practice' ? soloDeadline() : null,
  };
}
export async function dailyDeck(k: Knex, day: string, mode: Mode, hand: HandSize = 5): Promise<Deck> {
  const slot = day + ':' + slotMode(mode, hand);
  let row = await k('timeline_daily').where({ slot }).first();
  if (!row) {
    await k('timeline_daily')
      .insert({ slot, deck: JSON.stringify(await newDeck(k, mode, undefined, hand)) })
      .onConflict('slot')
      .ignore();
    row = await k('timeline_daily').where({ slot }).first();
  }
  return JSON.parse(row.deck);
}
const soloDeadline = () => Date.now() + SINGLE_GAME_TTL_SECONDS * 1000;
function overdue(row: any) {
  return row?.status === 'playing' && row.expires_at != null && Number(row.expires_at) <= Date.now();
}
export async function expireSoloGames() {
  await db('timeline_games').where({ scene: 'practice', status: 'playing' }).where('expires_at', '<=', Date.now()).delete();
}
export function start(owner: Owner, mode: Mode, scene: 'practice' | 'daily', hand: HandSize = 5) {
  return transaction(trx => startIn(trx, owner, mode, scene, hand));
}
async function startIn(trx: Knex.Transaction, owner: Owner, mode: Mode, scene: 'practice' | 'daily', hand: HandSize = 5) {
  const day = scene === 'daily' ? today() : null,
    slot = [owner.key, scene, slotMode(mode, hand), day].join('|');
  let row = await lockRow(trx, 'timeline_games', { slot });
  if (overdue(row)) {
    await trx('timeline_games').where({ id: row.id }).delete();
    row = undefined;
  }
  if (!row) {
    await requireNewGames(trx);
    const recent = new Set<string>();
    if (scene === 'practice') {
      const last = await trx('timeline_games')
        .where({ owner: owner.key, scene, mode, size: hand })
        .orderBy('created_at', 'desc')
        .limit(3)
        .select('deck');
      for (const r of last)
        for (const card of (JSON.parse(r.deck) as Deck).cards) recent.add(card.sourceId);
    }
    const deck = day ? await dailyDeck(trx, day, mode, hand) : await newDeck(trx, mode, recent, hand);
    const candidate = gameRow(owner, mode, scene, deck, slot, day, null);
    // A concurrent tab can finish its new practice game before this transaction gets the slot.
    for (let attempt = 0; !row && attempt < 3; attempt++) {
      await trx('timeline_games').insert(candidate).onConflict('slot').ignore();
      row = await lockRow(trx, 'timeline_games', { slot });
    }
    if (!row) throw new HttpError(409, 'RESOURCE_BUSY');
  }
  if (row.solo_left_at != null) {
    await trx('timeline_games').where({ id: row.id }).update({ solo_left_at: null, expires_at: soloDeadline() });
  }
  return gameView(row);
}
export function gameView(row: any, parsedDeck?: Deck) {
  const deck: Deck = parsedDeck ?? JSON.parse(row.deck);
  const result = row.status === 'finished' ? JSON.parse(row.answer) : null;
  return {
    gameId: String(row.id),
    mode: row.mode as Mode,
    hand: deck.cards.length,
    variant: 'timeline-sort' as const,
    scene: row.scene as Scene,
    day: row.day as string | null,
    status: row.status as string,
    release: deck.release,
    rule: deck.rule,
    gap: deck.gap,
    ...(row.scene === 'practice' && row.status === 'playing' ? {
      draft: row.solo_draft ? JSON.parse(row.solo_draft) : { revision: 0, order: deck.cards.map(c => c.key) },
    } : {}),
    ...(row.series_result ? { series: JSON.parse(row.series_result) } : {}),
    ...(row.status === 'sealed' ? { submittedOrder: JSON.parse(row.answer).order } : {}),
    cards: deck.cards.map((c) => ({
      key: c.key,
      cn: c.cn,
      en: c.en,
      category: c.category,
      ...(c.thumb ? { image: '/api/timeline-sort/media/' + c.thumb } : {}),
      ...(result ? { date: c.date, kind: c.kind, url: c.url, importance: c.importance } : {}),
    })),
    result: result
      ? {
          order: result.order,
          correct: result.correct,
          score: row.score,
          pairs: row.pairs,
          totalPairs: result.totalPairs,
          mistake: result.mistake,
          ...(result.autoSubmitted ? { autoSubmitted: true } : {}),
        }
      : null,
  };
}
export async function owned(id: string, owner: Owner, scene: Scene) {
  const row = await db('timeline_games').where({ id, owner: owner.key, scene }).first();
  if (!row || overdue(row)) throw new HttpError(404, 'GAME_NOT_FOUND');
  return row;
}
export async function submitIn(
  trx: Knex.Transaction,
  id: string,
  owner: Owner,
  scene: Scene,
  input: unknown,
  autoSubmitted = false,
) {
  const p = submission.safeParse(input);
  if (!p.success) throw new HttpError(400, 'VALIDATION_FAILED');
  const row = await lockRow(trx, 'timeline_games', { id, owner: owner.key, scene });
  if (!row || overdue(row)) throw new HttpError(404, 'GAME_NOT_FOUND');
  if (row.answer) {
    const old = JSON.parse(row.answer);
    if (p.data.order.join() !== old.order.join()) throw new HttpError(409, 'STALE_ROUND');
    return gameView(row);
  }
  if (row.status !== 'playing') throw new HttpError(409, 'STALE_ROUND');
  const deck: Deck = JSON.parse(row.deck);
  const result = grade(deck, p.data.order);
  const patch = {
    status: scene === 'friend' ? 'sealed' : 'finished',
    score: result.score,
    pairs: result.pairs,
    finished_at: Date.now(),
    slot: scene === 'practice' ? null : row.slot,
    expires_at: null, solo_left_at: null, solo_draft: null,
    answer: JSON.stringify({ ...result, requestId: p.data.requestId, ...(autoSubmitted ? { autoSubmitted: true } : {}) }),
  };
  await trx('timeline_games').where({ id }).update(patch);
  await recordCareer(trx, id, deck);
  onCommit(trx, async () => {
    const tasks: Promise<void>[] = [invalidateTimelineSummary(owner.key, row.mode, row.size, scene)];
    if (scene === 'daily' && row.day) tasks.push(invalidateDailyBoard(row.day, row.mode, row.size));
    await Promise.all(tasks);
  });
  return gameView({ ...row, ...patch }, deck);
}
async function abandon(id: string, owner: Owner) {
  const existing = await owned(id, owner, 'practice');
  await db('timeline_games')
    .where({ id, status: 'playing' })
    .where('expires_at', '>', Date.now())
    .update({ slot: null, expires_at: null, solo_left_at: null, solo_draft: null, status: 'abandoned', finished_at: Date.now() });
  await invalidateTimelineSummary(owner.key, existing.mode, existing.size, 'practice');
  return gameView(await owned(id, owner, 'practice'));
}
const soloCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('restart') }).strict(),
  z.object({ action: z.literal('draft'), revision: z.number().int().nonnegative(), order: z.array(z.string().uuid()).min(5).max(7) }).strict(),
]);
async function command(owner: Owner, id: string, body: unknown) {
  const input = soloCommand.safeParse(body);
  if (!input.success) throw new HttpError(400, 'VALIDATION_FAILED');
  return transaction(async trx => {
    const row = await lockRow(trx, 'timeline_games', { id, owner: owner.key, scene: 'practice' });
    if (!row || overdue(row)) throw new HttpError(404, 'GAME_NOT_FOUND');
    if (input.data.action === 'restart') {
      if (row.replacement_id) {
        const next = await trx('timeline_games').where({ id: row.replacement_id, owner: owner.key }).first();
        if (!next || overdue(next) || next.status === 'abandoned') throw new HttpError(409, 'STALE_ROUND');
        return gameView(next);
      }
      if (row.status === 'playing') {
        await trx('timeline_games').where({ id }).update({ status: 'abandoned', slot: null, expires_at: null,
          solo_draft: null, solo_left_at: null, finished_at: Date.now() });
        onCommit(trx, () => invalidateTimelineSummary(owner.key, row.mode, row.size, 'practice'));
      } else if (row.status !== 'finished') throw new HttpError(409, 'STALE_ROUND');
      const next = await startIn(trx, owner, row.mode, 'practice', row.size);
      await trx('timeline_games').where({ id }).update({ replacement_id: next.gameId });
      return next;
    }
    if (row.status !== 'playing') return { closed: true };
    const { revision, order } = input.data;
    const keys = (JSON.parse(row.deck) as Deck).cards.map(c => c.key);
    if (order.length !== keys.length || new Set(order).size !== keys.length || order.some(k => !keys.includes(k)))
      throw new HttpError(400, 'VALIDATION_FAILED');
    const current = row.solo_draft ? JSON.parse(row.solo_draft) : { revision: 0, order: keys };
    if (current.revision !== revision || order.every((key, i) => key === current.order[i])) return current;
    const draft = { revision: revision + 1, order };
    await trx('timeline_games').where({ id }).update({ solo_draft: JSON.stringify(draft),
      solo_left_at: null, expires_at: soloDeadline() });
    return draft;
  });
}
export const timelineSolo: SoloVariantAdapter = {
  owns: async (id, owner) =>
    Boolean(await db('timeline_games').where({ id, owner: owner.key, scene: 'practice' }).first('id')),
  start: (ctx, mode, options) => {
    const hand = handSize.default(5).safeParse(options.hand);
    if (!hand.success) throw new HttpError(400, 'VALIDATION_FAILED');
    return start(ctx.owner, parseMode(mode), 'practice', hand.data);
  },
  state: async (ctx, id) => gameView(await owned(id, ctx.owner, 'practice')),
  guess: (ctx, id, body) => transaction((trx) => submitIn(trx, id, ctx.owner, 'practice', body)),
  command: (ctx, id, body) => command(ctx.owner, id, body),
  giveup: (ctx, id) => abandon(id, ctx.owner),
  exit: async (ctx, id) => {
    await owned(id, ctx.owner, 'practice');
    await db('timeline_games').where({ id, status: 'playing' }).whereNull('solo_left_at')
      .where('expires_at', '>', Date.now()).update({ solo_left_at: Date.now(), expires_at: soloDeadline() });
  },
};
