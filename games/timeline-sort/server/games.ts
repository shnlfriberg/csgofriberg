import { z } from 'zod';
import { SINGLE_GAME_TTL_SECONDS } from '../../../server/src/services/singleGameStore';
import { withKeyLock } from '../../../server/src/services/keyLock';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../../../server/src/db/knex';
import { lockRow, onCommit, transaction } from '../../../server/src/db/transaction';
import { HttpError } from '../../../server/src/middleware/common';
import type { SoloVariantAdapter } from '../../../server/src/services/soloGames';
import { recordCareer } from './career';
import { requireNewGames } from './features';
import { newDeck } from './catalog';
import {
  deleteTimelinePracticeGame,
  expireTimelinePracticeGames,
  readTimelinePracticeGame,
  readTimelinePracticeSlot,
  saveTimelinePracticeGame,
  type TimelinePracticeState,
} from './practiceStore';
import { cardOrder, difficulty, grade, handSize, submission, type Deck, type HandSize, type Mode } from './rules';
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
const practiceLockKey = (ownerKey: string) => 'timeline:practice:' + ownerKey;
function overdue(row: any) {
  return row?.status === 'playing' && row.expires_at != null && Number(row.expires_at) <= Date.now();
}
function practiceToRow(state: TimelinePracticeState) {
  return {
    id: state.id,
    owner: state.owner,
    display_name: state.displayName,
    user_id: state.userId,
    mode: state.mode,
    scene: 'practice' as const,
    size: state.size,
    slot: null,
    day: null,
    room_id: null,
    status: 'playing' as const,
    answer: null,
    series_result: null,
    score: null,
    pairs: null,
    created_at: state.createdAt,
    finished_at: null,
    expires_at: state.expiresAt,
    solo_left_at: state.soloLeftAt,
    solo_draft: state.draft,
    replacement_id: null,
    _deck: state.deck,
  };
}
function settledPracticeRow(
  state: TimelinePracticeState,
  overrides: {
    status: 'finished' | 'abandoned';
    finished_at: number;
    score?: number | null;
    pairs?: number | null;
    answer?: string | null;
    replacement_id?: string | null;
  },
) {
  return {
    id: state.id,
    owner: state.owner,
    display_name: state.displayName,
    user_id: state.userId,
    mode: state.mode,
    scene: 'practice' as const,
    deck: JSON.stringify(state.deck),
    size: state.size,
    slot: null,
    day: null,
    room_id: null,
    status: overrides.status,
    answer: overrides.answer ?? null,
    series_result: null,
    score: overrides.score ?? null,
    pairs: overrides.pairs ?? null,
    created_at: state.createdAt,
    finished_at: overrides.finished_at,
    expires_at: null,
    solo_left_at: null,
    solo_draft: null,
    replacement_id: overrides.replacement_id ?? null,
  };
}
async function recentPracticeCards(k: Knex, ownerKey: string, mode: Mode, hand: HandSize): Promise<Set<string>> {
  const recent = new Set<string>();
  const last = await k('timeline_games')
    .where({ owner: ownerKey, scene: 'practice', mode, size: hand })
    .orderBy('created_at', 'desc')
    .limit(3)
    .select('deck');
  for (const r of last) {
    for (const card of (JSON.parse(r.deck) as Deck).cards) recent.add(card.sourceId);
  }
  return recent;
}
function buildPracticeState(owner: Owner, mode: Mode, hand: HandSize, deck: Deck): TimelinePracticeState {
  const now = Date.now();
  return {
    id: randomUUID(),
    owner: owner.key,
    displayName: owner.name,
    userId: owner.userId,
    mode,
    size: hand,
    deck,
    draft: null,
    createdAt: now,
    expiresAt: now + SINGLE_GAME_TTL_SECONDS * 1000,
    soloLeftAt: null,
  };
}
export async function expireSoloGames() {
  const now = Date.now();
  await expireTimelinePracticeGames(now);
  await db('timeline_games').where({ scene: 'practice', status: 'playing' }).where('expires_at', '<=', now).delete();
}
export function start(owner: Owner, mode: Mode, scene: 'practice' | 'daily', hand: HandSize = 5) {
  if (scene === 'practice') return startPractice(owner, mode, hand);
  return transaction(trx => startIn(trx, owner, mode, scene, hand));
}
async function startPractice(owner: Owner, mode: Mode, hand: HandSize) {
  return withKeyLock(practiceLockKey(owner.key), async () => {
    const sMode = slotMode(mode, hand);
    const slotGameId = await readTimelinePracticeSlot(owner.key, sMode);
    if (slotGameId) {
      const state = await readTimelinePracticeGame(slotGameId);
      if (state && state.owner === owner.key && state.expiresAt > Date.now()) {
        if (state.soloLeftAt != null) {
          state.soloLeftAt = null;
          state.expiresAt = soloDeadline();
          await saveTimelinePracticeGame(state, { updateSlot: true });
        }
        return gameView(practiceToRow(state), state.deck);
      }
    }
    // Rolling-upgrade safety: resume an existing active non-overdue legacy SQL practice row if present.
    const legacySlot = [owner.key, 'practice', sMode, null].join('|');
    const legacyRow = await db('timeline_games').where({ slot: legacySlot }).first();
    if (legacyRow) {
      if (overdue(legacyRow)) {
        await db('timeline_games').where({ id: legacyRow.id, status: 'playing' }).delete();
      } else {
        if (legacyRow.solo_left_at != null) {
          await db('timeline_games')
            .where({ id: legacyRow.id })
            .update({ solo_left_at: null, expires_at: soloDeadline() });
        }
        return gameView(legacyRow);
      }
    }
    await requireNewGames(db);
    const recent = await recentPracticeCards(db, owner.key, mode, hand);
    const deck = await newDeck(db, mode, recent, hand);
    const state = buildPracticeState(owner, mode, hand, deck);
    await saveTimelinePracticeGame(state, { updateSlot: true });
    return gameView(practiceToRow(state), state.deck);
  });
}
async function startIn(trx: Knex.Transaction, owner: Owner, mode: Mode, scene: 'daily', hand: HandSize = 5) {
  const day = today(),
    slot = [owner.key, scene, slotMode(mode, hand), day].join('|');
  let row = await lockRow(trx, 'timeline_games', { slot });
  if (overdue(row)) {
    await trx('timeline_games').where({ id: row.id }).delete();
    row = undefined;
  }
  if (!row) {
    await requireNewGames(trx);
    const deck = await dailyDeck(trx, day, mode, hand);
    const candidate = gameRow(owner, mode, scene, deck, slot, day, null);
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
  const deck: Deck = parsedDeck ?? row._deck ?? JSON.parse(row.deck);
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
      draft: row.solo_draft
        ? (typeof row.solo_draft === 'string' ? JSON.parse(row.solo_draft) : row.solo_draft)
        : { revision: 0, order: deck.cards.map(c => c.key) },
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
  if (scene === 'practice') {
    const state = await readTimelinePracticeGame(id);
    if (state && state.owner === owner.key) {
      if (state.expiresAt <= Date.now()) throw new HttpError(404, 'GAME_NOT_FOUND');
      return practiceToRow(state);
    }
  }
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
  if (!row) {
    if (scene !== 'practice') throw new HttpError(404, 'GAME_NOT_FOUND');
    const state = await readTimelinePracticeGame(id);
    if (!state || state.owner !== owner.key || state.expiresAt <= Date.now()) {
      throw new HttpError(404, 'GAME_NOT_FOUND');
    }
    const result = grade(state.deck, p.data.order);
    const settled = settledPracticeRow(state, {
      status: 'finished',
      score: result.score,
      pairs: result.pairs,
      finished_at: Date.now(),
      answer: JSON.stringify({
        ...result,
        requestId: p.data.requestId,
        ...(autoSubmitted ? { autoSubmitted: true } : {}),
      }),
    });
    const inserted = await trx('timeline_games').insert(settled).onConflict('id').ignore().returning('id');
    if (!inserted.length) {
      const existing = await trx('timeline_games').where({ id, owner: owner.key, scene: 'practice' }).first();
      if (!existing) throw new HttpError(404, 'GAME_NOT_FOUND');
      if (existing.answer) {
        const old = JSON.parse(existing.answer);
        if (p.data.order.join() !== old.order.join()) throw new HttpError(409, 'STALE_ROUND');
        return gameView(existing);
      }
      throw new HttpError(409, 'STALE_ROUND');
    }
    await recordCareer(trx, id, state.deck);
    onCommit(trx, async () => {
      await deleteTimelinePracticeGame(state);
      await invalidateTimelineSummary(owner.key, state.mode, state.size, 'practice');
    });
    return gameView(settled, state.deck);
  }
  if (overdue(row)) throw new HttpError(404, 'GAME_NOT_FOUND');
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
  return withKeyLock(practiceLockKey(owner.key), async () => {
    const state = await readTimelinePracticeGame(id);
    if (state && state.owner === owner.key) {
      if (state.expiresAt <= Date.now()) throw new HttpError(404, 'GAME_NOT_FOUND');
      const abandonedRow = settledPracticeRow(state, {
        status: 'abandoned',
        finished_at: Date.now(),
      });
      const inserted = await db('timeline_games')
        .insert(abandonedRow)
        .onConflict('id')
        .ignore()
        .returning('id');
      await deleteTimelinePracticeGame(state);
      if (inserted.length) {
        await invalidateTimelineSummary(owner.key, state.mode, state.size, 'practice');
        return gameView(abandonedRow, state.deck);
      }
      const existing = await db('timeline_games').where({ id, owner: owner.key, scene: 'practice' }).first();
      if (!existing || overdue(existing)) throw new HttpError(404, 'GAME_NOT_FOUND');
      return gameView(existing);
    }
    const existing = await db('timeline_games').where({ id, owner: owner.key, scene: 'practice' }).first();
    if (!existing || overdue(existing)) throw new HttpError(404, 'GAME_NOT_FOUND');
    if (existing.status === 'playing') {
      await db('timeline_games')
        .where({ id, status: 'playing' })
        .where('expires_at', '>', Date.now())
        .update({ slot: null, expires_at: null, solo_left_at: null, solo_draft: null, status: 'abandoned', finished_at: Date.now() });
      await invalidateTimelineSummary(owner.key, existing.mode, existing.size, 'practice');
    }
    const updated = await db('timeline_games').where({ id, owner: owner.key, scene: 'practice' }).first();
    if (!updated || overdue(updated)) throw new HttpError(404, 'GAME_NOT_FOUND');
    return gameView(updated);
  });
}
const soloCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('restart') }).strict(),
  z.object({ action: z.literal('draft'), revision: z.number().int().nonnegative(), order: cardOrder }).strict(),
]);
async function command(owner: Owner, id: string, body: unknown) {
  const input = soloCommand.safeParse(body);
  if (!input.success) throw new HttpError(400, 'VALIDATION_FAILED');
  return withKeyLock(practiceLockKey(owner.key), async () => {
    if (input.data.action === 'draft') {
      const { revision, order } = input.data;
      const state = await readTimelinePracticeGame(id);
      if (state && state.owner === owner.key) {
        if (state.expiresAt <= Date.now()) throw new HttpError(404, 'GAME_NOT_FOUND');
        const keys = state.deck.cards.map(c => c.key);
        if (order.length !== keys.length || new Set(order).size !== keys.length || order.some(k => !keys.includes(k))) {
          throw new HttpError(400, 'VALIDATION_FAILED');
        }
        const current = state.draft ?? { revision: 0, order: keys };
        if (current.revision !== revision || order.every((key, i) => key === current.order[i])) return current;
        const draft = { revision: revision + 1, order };
        state.draft = draft;
        state.soloLeftAt = null;
        state.expiresAt = soloDeadline();
        await saveTimelinePracticeGame(state, { updateSlot: true });
        return draft;
      }
      return transaction(async trx => {
        const row = await lockRow(trx, 'timeline_games', { id, owner: owner.key, scene: 'practice' });
        if (!row || overdue(row)) throw new HttpError(404, 'GAME_NOT_FOUND');
        if (row.status !== 'playing') return { closed: true };
        const keys = (JSON.parse(row.deck) as Deck).cards.map(c => c.key);
        if (order.length !== keys.length || new Set(order).size !== keys.length || order.some(k => !keys.includes(k))) {
          throw new HttpError(400, 'VALIDATION_FAILED');
        }
        const current = row.solo_draft ? JSON.parse(row.solo_draft) : { revision: 0, order: keys };
        if (current.revision !== revision || order.every((key, i) => key === current.order[i])) return current;
        const draft = { revision: revision + 1, order };
        await trx('timeline_games').where({ id }).update({
          solo_draft: JSON.stringify(draft),
          solo_left_at: null,
          expires_at: soloDeadline(),
        });
        return draft;
      });
    }

    // action === 'restart'
    const state = await readTimelinePracticeGame(id);
    if (state && state.owner === owner.key) {
      if (state.expiresAt <= Date.now()) throw new HttpError(404, 'GAME_NOT_FOUND');
      const existingSql = await db('timeline_games').where({ id, owner: owner.key, scene: 'practice' }).first();
      if (!existingSql) {
        await requireNewGames(db);
        const recent = await recentPracticeCards(db, owner.key, state.mode, state.size);
        for (const card of state.deck.cards) recent.add(card.sourceId);
        const nextDeck = await newDeck(db, state.mode, recent, state.size);
        const nextState = buildPracticeState(owner, state.mode, state.size, nextDeck);
        const abandonedRow = settledPracticeRow(state, {
          status: 'abandoned',
          finished_at: Date.now(),
          replacement_id: nextState.id,
        });
        const inserted = await db('timeline_games')
          .insert(abandonedRow)
          .onConflict('id')
          .ignore()
          .returning('id');
        if (inserted.length) {
          await deleteTimelinePracticeGame(state);
          await saveTimelinePracticeGame(nextState, { updateSlot: true });
          await invalidateTimelineSummary(owner.key, state.mode, state.size, 'practice');
          return gameView(practiceToRow(nextState), nextState.deck);
        }
      }
    }

    const row = await db('timeline_games').where({ id, owner: owner.key, scene: 'practice' }).first();
    if (!row || overdue(row)) throw new HttpError(404, 'GAME_NOT_FOUND');
    if (row.replacement_id) {
      const replacementState = await readTimelinePracticeGame(row.replacement_id);
      if (replacementState && replacementState.owner === owner.key) {
        if (replacementState.expiresAt <= Date.now()) throw new HttpError(409, 'STALE_ROUND');
        return gameView(practiceToRow(replacementState), replacementState.deck);
      }
      const next = await db('timeline_games').where({ id: row.replacement_id, owner: owner.key }).first();
      if (!next || overdue(next) || next.status === 'abandoned') throw new HttpError(409, 'STALE_ROUND');
      return gameView(next);
    }
    if (row.status !== 'finished' && row.status !== 'playing') throw new HttpError(409, 'STALE_ROUND');

    const mode = row.mode as Mode;
    const hand = row.size as HandSize;
    const sMode = slotMode(mode, hand);

    if (row.status === 'finished') {
      const slotGameId = await readTimelinePracticeSlot(owner.key, sMode);
      if (slotGameId) {
        const activeState = await readTimelinePracticeGame(slotGameId);
        if (activeState && activeState.owner === owner.key && activeState.expiresAt > Date.now()) {
          if (activeState.soloLeftAt != null) {
            activeState.soloLeftAt = null;
            activeState.expiresAt = soloDeadline();
            await saveTimelinePracticeGame(activeState, { updateSlot: true });
          }
          await db('timeline_games').where({ id }).update({ replacement_id: activeState.id });
          return gameView(practiceToRow(activeState), activeState.deck);
        }
      }
      await requireNewGames(db);
      const recent = await recentPracticeCards(db, owner.key, mode, hand);
      const nextDeck = await newDeck(db, mode, recent, hand);
      const nextState = buildPracticeState(owner, mode, hand, nextDeck);
      await saveTimelinePracticeGame(nextState, { updateSlot: true });
      await db('timeline_games').where({ id }).update({ replacement_id: nextState.id });
      return gameView(practiceToRow(nextState), nextState.deck);
    }

    // Legacy SQL playing row
    await requireNewGames(db);
    const recent = await recentPracticeCards(db, owner.key, mode, hand);
    const nextDeck = await newDeck(db, mode, recent, hand);
    const nextState = buildPracticeState(owner, mode, hand, nextDeck);
    await transaction(async trx => {
      const locked = await lockRow(trx, 'timeline_games', { id, owner: owner.key, scene: 'practice' });
      if (!locked || overdue(locked)) throw new HttpError(404, 'GAME_NOT_FOUND');
      if (locked.status !== 'playing') throw new HttpError(409, 'STALE_ROUND');
      await trx('timeline_games').where({ id }).update({
        status: 'abandoned',
        slot: null,
        expires_at: null,
        solo_draft: null,
        solo_left_at: null,
        finished_at: Date.now(),
        replacement_id: nextState.id,
      });
      onCommit(trx, () => invalidateTimelineSummary(owner.key, mode, hand, 'practice'));
    });
    await saveTimelinePracticeGame(nextState, { updateSlot: true });
    return gameView(practiceToRow(nextState), nextState.deck);
  });
}
export const timelineSolo: SoloVariantAdapter = {
  owns: async (id, owner) => {
    const state = await readTimelinePracticeGame(id);
    if (state && state.owner === owner.key && state.expiresAt > Date.now()) return true;
    return Boolean(await db('timeline_games').where({ id, owner: owner.key, scene: 'practice' }).first('id'));
  },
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
    await withKeyLock(practiceLockKey(ctx.owner.key), async () => {
      const state = await readTimelinePracticeGame(id);
      if (state && state.owner === ctx.owner.key) {
        if (state.expiresAt <= Date.now()) throw new HttpError(404, 'GAME_NOT_FOUND');
        if (state.soloLeftAt == null) {
          state.soloLeftAt = Date.now();
          state.expiresAt = soloDeadline();
          await saveTimelinePracticeGame(state, { updateSlot: true });
        }
        return;
      }
      const row = await db('timeline_games').where({ id, owner: ctx.owner.key, scene: 'practice' }).first();
      if (!row || overdue(row)) throw new HttpError(404, 'GAME_NOT_FOUND');
      await db('timeline_games').where({ id, status: 'playing' }).whereNull('solo_left_at')
        .where('expires_at', '>', Date.now()).update({ solo_left_at: Date.now(), expires_at: soloDeadline() });
    });
  },
};
