import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, HttpError, validateBody } from '../middleware/common';
import { factCatalogPath, openFactCatalog } from './factCatalog';
import { gameView } from '../timeline-sort/games';
import {
  cardDateKind, cardSchema, difficulty, draw, grade, handSize, ruleVersion, rulesByHand,
  type Deck, type SourceCard,
} from '../timeline-sort/rules';

const settings = z.object({ mode: difficulty, hand: handSize });
const evaluation = settings.extend({
  release: z.string().length(64), gameId: z.uuid(),
  picks: z.array(z.object({ key: z.uuid(), sourceId: z.string().min(1).max(200) })).min(5).max(7),
  order: z.array(z.uuid()).min(5).max(7),
});
type Pool = { file: string; mtimeMs: number; version: string; cards: SourceCard[]; byId: Map<string, SourceCard> };
let cache: Pool | undefined;

async function loadPool() {
  const file = factCatalogPath();
  let info;
  try {
    info = await stat(file);
  } catch {
    throw new HttpError(404, 'NOT_FOUND');
  }
  if (cache && cache.file === file && cache.mtimeMs === info.mtimeMs) return cache;
  const db = openFactCatalog(file);
  if (!db) throw new HttpError(404, 'NOT_FOUND');
  try {
    db.exec('BEGIN');
    const meta = db.prepare("SELECT value FROM meta WHERE key='playtest_version'").get();
    if (!meta?.value) throw new HttpError(409, 'GAME_VARIANT_UNAVAILABLE');
    const version = String(meta.value);
    const cards = db.prepare('SELECT payload FROM playtest_cards ORDER BY id').all()
      .map(r => cardSchema.parse(JSON.parse(String(r.payload))));
    cache = { file, mtimeMs: info.mtimeMs, version, cards, byId: new Map(cards.map(c => [c.id, c])) };
    return cache;
  } finally {
    db.close();
  }
}

// Admin-only sample games are stateless. No identity, game, daily puzzle or score is stored.
export const factPlaytest = Router();
factPlaytest.post('/', validateBody(settings), asyncHandler(async (req, res) => {
  const { mode, hand } = settings.parse(req.body);
  const pool = await loadPool();
  const deck = draw(pool.cards, pool.version, mode, undefined, undefined, hand);
  const game = gameView({ id: randomUUID(), deck: JSON.stringify(deck), mode, scene: 'practice', status: 'playing' });
  res.json({ game, picks: deck.cards.map(({ key, sourceId }) => ({ key, sourceId })) });
}));
factPlaytest.post('/grade', validateBody(evaluation), asyncHandler(async (req, res) => {
  const { mode, hand, picks, release, gameId, order } = evaluation.parse(req.body);
  const pool = await loadPool();
  if (pool.version !== release) throw new HttpError(409, 'STALE_ROUND');
  if (picks.length !== hand || new Set(picks.map(p => p.sourceId)).size !== hand ||
      new Set(picks.map(p => p.key)).size !== hand) throw new HttpError(400, 'VALIDATION_FAILED');
  const deck: Deck = { release, rule: ruleVersion, gap: rulesByHand[hand][mode].gap, cards: picks.map(({ key, sourceId }) => {
    const card = pool.byId.get(sourceId);
    if (!card?.importance || card.importance === 'reference') throw new HttpError(400, 'VALIDATION_FAILED');
    return { key, sourceId, cn: card.text_cn, en: card.text_en, category: card.category, date: card.date,
      kind: cardDateKind(card), url: card.news_url, importance: card.importance, thumb: card.approved_image };
  }) };
  const result = grade(deck, order);
  res.json(gameView({ id: gameId, deck: JSON.stringify(deck), mode, scene: 'practice', status: 'finished',
    answer: JSON.stringify(result), score: result.score, pairs: result.pairs }));
}));
