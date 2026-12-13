import { randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { TIMELINE_HAND_SIZES, type TimelineHandSize } from '@friberg/shared-core';
import { HttpError } from '../middleware/common';
import { newsImportance } from '../services/newsImportance';

export const difficulties = ['easy', 'normal', 'hard', 'historian'] as const;
export const difficulty = z.enum(difficulties);
export type Mode = z.infer<typeof difficulty>;
export const handSizes = TIMELINE_HAND_SIZES;
export const handSize = z.literal(handSizes);
export type HandSize = TimelineHandSize;
const legacyDifficulty = z.enum(['normal', 'hard']);
type LegacyMode = z.infer<typeof legacyDifficulty>;
export const categories = [
  'top20',
  'transfer',
  'iconic_moment',
  'team_event',
  'system_change',
  'major_winner',
  'controversy',
  'map_pool',
  'record',
  'retirement',
] as const;
const text = z.string().trim().min(1).max(600);
// A named tournament edition and the player handle 1962 can contain four digits.
const labelledNumber = /(?:选手\s*|\bplayer\s+)1962\b|(?<=[\p{L}\p{N}])\s*(?:（(?:19|20)\d{2} 届）|\((?:19|20)\d{2} edition\))/giu;
const prompt = text.refine(v => !/(?:^|\D)(?:19|20)\d{2}(?!\d)/.test(v.replace(labelledNumber, ' ')));
const isoDate = z.iso.date();
export const cardSchema = z
  .object({
    id: z.string().min(1).max(200),
    text_cn: prompt,
    text_en: prompt,
    date: isoDate,
    category: z.enum(categories),
    band: legacyDifficulty,
    entities: z.array(text).max(40),
    news_url: z.url({ protocol: /^https?$/ }).nullable(),
    band_allow: z.array(legacyDifficulty).nullable().optional(),
    enabled: z.boolean().optional(),
    importance: newsImportance.optional(),
    importance_reason: text.optional(),
    event_key: z.string().max(200).refine((v) => v.trim().length > 0).optional(),
    approved_image: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    date_kind: z.enum(['final', 'ranking', 'announcement', 'effective', 'report']).optional(),
    subject_names: z.array(text).max(20).optional(),
    player_ids: z.array(z.number().int().positive()).max(40).optional(),
  })
  .passthrough();
export type SourceCard = z.infer<typeof cardSchema>;
export const catalogMaxCards = 100_000;
export const catalogImportBytes = 64 * 1024 * 1024;
export const manifest = z.object({ format: z.literal(1), cards: z.array(cardSchema).min(7).max(catalogMaxCards) });
export const cardOrder = z.array(z.string().uuid()).max(Math.max(...handSizes))
  .refine((order) => handSizes.some((size) => size === order.length));
export const submission = z
  .object({ order: cardOrder, requestId: z.string().uuid() })
  .strict();
export const ruleVersion = 2;
const tiers = ['historical', 'important', 'general', 'routine'] as const;
type Tier = (typeof tiers)[number];
type TierLimits = Record<Tier, { min: number; max: number }>;
interface Rule {
  size: HandSize;
  gap: number;
  importance: TierLimits;
}
const exact = (count: number) => ({ min: count, max: count });
function limits(historical: number, important: number, general: number) {
  return { historical: exact(historical), important: exact(important), general: exact(general), routine: exact(0) };
}
function historianLimits(otherCards: number) {
  return {
    historical: exact(2),
    important: { min: 0, max: otherCards },
    general: { min: 0, max: otherCards },
    routine: { min: 0, max: 2 },
  };
}
export const rulesByHand = {
  5: {
    easy: { size: 5, gap: 6, importance: limits(3, 2, 0) },
    normal: { size: 5, gap: 6, importance: limits(2, 3, 0) },
    hard: { size: 5, gap: 3, importance: limits(2, 2, 1) },
    historian: { size: 5, gap: 1, importance: historianLimits(3) },
  },
  7: {
    easy: { size: 7, gap: 6, importance: limits(4, 3, 0) },
    normal: { size: 7, gap: 6, importance: limits(3, 4, 0) },
    hard: { size: 7, gap: 3, importance: limits(3, 3, 1) },
    historian: { size: 7, gap: 1, importance: historianLimits(5) },
  },
} satisfies Record<HandSize, Record<Mode, Rule>>;
export const rules = rulesByHand[5];
export interface Card {
  key: string;
  sourceId: string;
  cn: string;
  en: string;
  category: (typeof categories)[number];
  date: string;
  kind: string;
  url: string | null;
  thumb?: string;
  players?: number[];
  importance?: Tier;
  rankedPlayer?: string; // v1 snapshots
  subjects?: string[];
}
interface LegacyDeck {
  rule: 1;
  release: string;
  gap: number;
  cards: Card[];
}
interface CurrentDeck {
  rule: typeof ruleVersion;
  release: string;
  gap: number;
  cards: (Card & { importance: Tier })[];
}
export type Deck = LegacyDeck | CurrentDeck;

export const legacyPlayable = (card: SourceCard, mode: LegacyMode) =>
  card.enabled !== false && card.importance !== 'reference' &&
  (mode === 'hard' || (card.band === 'normal' && (!card.band_allow || card.band_allow.includes('normal'))));

function playableTier(card: SourceCard, mode: Mode): Tier | undefined {
  const tier = card.importance;
  if (card.enabled !== false && tier && tier !== 'reference' && rules[mode].importance[tier]?.max > 0) return tier;
}

export const playable = (card: SourceCard, mode: Mode) => playableTier(card, mode) !== undefined;

interface Candidate {
  card: SourceCard;
  tier: Tier;
  event: number;
  day: number;
  nextDay: number;
}

function latestDay(year: number, month: number) {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function candidates(cards: SourceCard[], mode: Mode, gap: number) {
  const result: Candidate[] = [];
  const events = new Map<string, number>();
  for (const card of cards) {
    const tier = playableTier(card, mode);
    if (!tier) continue;
    const [year, month, day] = card.date.split('-').map(Number);
    const offset = month - 1 + gap;
    const nextYear = year + Math.floor(offset / 12);
    const nextMonth = offset % 12 + 1;
    const group = card.event_key?.trim() ||
      (typeof card.duplicate_group === 'string' ? card.duplicate_group.trim() : '');
    const key = group ? 'event:' + group : 'source:' + card.id;
    let event = events.get(key);
    if (event === undefined) {
      event = events.size;
      events.set(key, event);
    }
    result.push({
      card,
      tier,
      event,
      day: year * 10000 + month * 100 + day,
      nextDay: nextYear * 10000 + nextMonth * 100 + Math.min(day, latestDay(nextYear, nextMonth)),
    });
  }
  return result;
}

type RandomIndex = (upper: number) => number;
function shuffle<T>(cards: T[], random: RandomIndex) {
  for (let i = cards.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}
const emptyCounts = () => ({ historical: 0, important: 0, general: 0, routine: 0 });
type Counts = ReturnType<typeof emptyCounts>;

function canPick(tier: Tier, counts: Counts, remaining: number, limits: TierLimits) {
  if (counts[tier] >= limits[tier].max) return false;
  if (counts[tier] < limits[tier].min) return true;
  const required = tiers.reduce((total, next) => total + Math.max(0, limits[next].min - counts[next]), 0);
  return remaining > required;
}

function randomDeck(pool: Candidate[], rule: Rule, random: RandomIndex) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const selected: Candidate[] = [];
    const counts = emptyCounts();
    const remaining = pool.slice();
    while (remaining.length) {
      const index = random(remaining.length);
      const candidate = remaining[index];
      remaining[index] = remaining[remaining.length - 1];
      remaining.pop();
      if (!canPick(candidate.tier, counts, rule.size - selected.length, rule.importance)) continue;
      if (selected.some((prior) =>
        prior.event === candidate.event ||
        (prior.day < candidate.day ? prior.nextDay > candidate.day : candidate.nextDay > prior.day),
      )) continue;
      selected.push(candidate);
      counts[candidate.tier]++;
      if (selected.length === rule.size) return selected;
    }
  }
}

function firstAtOrAfter(sorted: Candidate[], day: number) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (sorted[middle].day < day) low = middle + 1;
    else high = middle;
  }
  return low;
}

function earliestDistinct(sorted: Candidate[], size: number) {
  const options: Candidate[][] = new Array(sorted.length + 1);
  options[sorted.length] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const candidate = sorted[i];
    options[i] = [candidate, ...options[i + 1].filter((next) => next.event !== candidate.event).slice(0, size - 1)];
  }
  return options;
}

function findDeck(pool: Candidate[], rule: Rule) {
  if (pool.length < rule.size) return;
  const byTier: Record<Tier, Candidate[]> = { historical: [], important: [], general: [], routine: [] };
  const lastDayByEvent = new Map<number, number>();
  for (const candidate of pool) {
    byTier[candidate.tier].push(candidate);
    lastDayByEvent.set(candidate.event, Math.max(candidate.day, lastDayByEvent.get(candidate.event) ?? 0));
  }
  if (lastDayByEvent.size < rule.size) return;
  const distinctCounts = Object.fromEntries(tiers.map((tier) => [tier, new Set(byTier[tier].map((c) => c.event)).size])) as Counts;
  if (tiers.some((tier) => distinctCounts[tier] < rule.importance[tier].min)) return;
  if (tiers.reduce((total, tier) => total + Math.min(distinctCounts[tier], rule.importance[tier].max), 0) < rule.size) return;
  for (const tier of tiers) byTier[tier].sort((a, b) => a.day - b.day);
  const options = Object.fromEntries(tiers.map((tier) => [tier, earliestDistinct(byTier[tier], rule.size)])) as Record<Tier, Candidate[][]>;
  const selected: Candidate[] = [];
  const used = new Set<number>();
  const counts = emptyCounts();
  const blocked = new Set<string>();

  function search(fromDay: number): boolean {
    const remaining = rule.size - selected.length;
    if (!remaining) return true;
    const usedAgain = [...used].filter((event) => lastDayByEvent.get(event)! >= fromDay).sort((a, b) => a - b);
    const state = [fromDay, ...tiers.map((tier) => counts[tier]), ...usedAgain].join(',');
    if (blocked.has(state)) return false;
    for (const tier of tiers) {
      if (!canPick(tier, counts, remaining, rule.importance)) continue;
      const start = firstAtOrAfter(byTier[tier], fromDay);
      let considered = 0;
      for (const candidate of options[tier][start]) {
        if (used.has(candidate.event)) continue;
        selected.push(candidate);
        used.add(candidate.event);
        counts[tier]++;
        if (search(candidate.nextDay)) return true;
        counts[tier]--;
        used.delete(candidate.event);
        selected.pop();
        // Among the earliest remaining event keys, at most remaining - 1 can
        // occur later in a valid deck. An earlier unused key of the same tier
        // can replace its next card and leaves every later date eligible.
        if (++considered === remaining) break;
        // An event that cannot appear after this date always dominates any
        // later candidate of the same tier.
        if (lastDayByEvent.get(candidate.event)! < candidate.nextDay) break;
      }
    }
    blocked.add(state);
    return false;
  }

  if (search(0)) return selected;
}

export function canDraw(cards: SourceCard[], mode: Mode, hand: HandSize = 5) {
  const rule = rulesByHand[hand][mode];
  return findDeck(candidates(cards, mode, rule.gap), rule) !== undefined;
}

export function cardDateKind(card: SourceCard) {
  return card.date_kind ?? (card.category === 'top20' ? 'ranking' : card.category === 'major_winner' ? 'final' : 'report');
}
export function draw(
  cards: SourceCard[],
  release: string,
  mode: Mode,
  recent = new Set<string>(),
  random: RandomIndex = randomInt,
  hand: HandSize = 5,
): CurrentDeck {
  const rule = rulesByHand[hand][mode];
  const pool = candidates(cards, mode, rule.gap);
  const preferred = recent.size ? pool.filter((c) => !recent.has(c.card.id)) : pool;
  for (const choice of preferred.length < pool.length ? [preferred, pool] : [pool]) {
    if (choice.length < rule.size) continue;
    const picked = randomDeck(choice, rule, random) ?? findDeck(choice, rule);
    if (!picked) continue;
    shuffle(picked, random);
    if (picked.every((p, i) => !i || picked[i - 1].day < p.day)) picked.reverse();
    return {
      rule: ruleVersion,
      release,
      gap: rule.gap,
      cards: picked.map(({ card, tier }) => ({
        players: card.player_ids,
        subjects:
          card.subject_names ??
          (card.category === 'top20' || card.category === 'retirement' ? card.entities.slice(0, 1) : []),
        key: randomUUID(),
        sourceId: card.id,
        thumb: card.approved_image,
        cn: card.text_cn,
        en: card.text_en,
        category: card.category,
        date: card.date,
        kind: cardDateKind(card),
        url: card.news_url,
        importance: tier,
      })),
    };
  }
  throw new HttpError(409, 'GAME_VARIANT_UNAVAILABLE', { mode, hand });
}
export function grade(deck: Deck, order: string[]) {
  const sorted = deck.cards.slice().sort((a, b) => a.date.localeCompare(b.date));
  const positions = new Map(sorted.map((c, i) => [c.key, i]));
  if (
    order.length !== sorted.length ||
    new Set(order).size !== sorted.length ||
    order.some((k) => !positions.has(k))
  )
    throw new HttpError(400, 'VALIDATION_FAILED');
  let score = 0,
    pairs = 0;
  let mistake: { first: string; second: string; days: number } | null = null;
  order.forEach((key, i) => {
    const pos = positions.get(key)!;
    if (pos === i) score++;
    for (const other of order.slice(i + 1)) {
      const j = positions.get(other)!;
      if (j > pos) pairs++;
      else {
        const days = (Date.parse(sorted[pos].date) - Date.parse(sorted[j].date)) / 86400000;
        if (!mistake || days < mistake.days) mistake = { first: other, second: key, days };
      }
    }
  });
  return {
    score,
    pairs,
    totalPairs: (order.length * (order.length - 1)) / 2,
    mistake,
    order,
    correct: sorted.map((c) => c.key),
  };
}
