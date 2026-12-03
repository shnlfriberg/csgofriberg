import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { inspectManifest } from '../../src/timeline-sort/catalog';
import starter from '../../src/timeline-sort/starter.json';
import {
  canDraw, cardSchema, difficulties, draw, grade, handSize, handSizes, manifest, rules, rulesByHand, submission,
  type Deck, type HandSize, type Mode, type SourceCard,
} from '../../src/timeline-sort/rules';

const source = (id: string, date: string, importance?: SourceCard['importance']): SourceCard => ({
  id,
  date,
  importance,
  text_cn: '同队选手',
  text_en: 'Same team',
  category: 'top20',
  band: 'hard',
  band_allow: ['hard'],
  entities: ['navi'],
  news_url: null,
});

const unchangedShuffle = (upper: number) => upper - 1;
const seededRandom = (initial: number) => {
  let state = initial;
  return (upper: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * upper);
  };
};

function minimumDate(previous: string, gap: number) {
  const [year, month, day] = previous.split('-').map(Number);
  const end = new Date(Date.UTC(year, month + gap, 0)).getUTCDate();
  return new Date(Date.UTC(year, month + gap - 1, Math.min(day, end))).toISOString().slice(0, 10);
}

const exactTierCounts = {
  5: {
    easy: { historical: [3, 3], important: [2, 2], general: [0, 0], routine: [0, 0] },
    normal: { historical: [2, 2], important: [3, 3], general: [0, 0], routine: [0, 0] },
    hard: { historical: [2, 2], important: [2, 2], general: [1, 1], routine: [0, 0] },
    historian: { historical: [2, 2], important: [0, 3], general: [0, 3], routine: [0, 2] },
  },
  7: {
    easy: { historical: [4, 4], important: [3, 3], general: [0, 0], routine: [0, 0] },
    normal: { historical: [3, 3], important: [4, 4], general: [0, 0], routine: [0, 0] },
    hard: { historical: [3, 3], important: [3, 3], general: [1, 1], routine: [0, 0] },
    historian: { historical: [2, 2], important: [0, 5], general: [0, 5], routine: [0, 2] },
  },
};
const gaps = { easy: 6, normal: 6, hard: 3, historian: 1 };

function meetsTierCounts(cards: { importance?: SourceCard['importance'] }[], mode: Mode, hand: HandSize) {
  return cards.every((card) => card.importance && card.importance !== 'reference') &&
    Object.entries(exactTierCounts[hand][mode]).every(([tier, [min, max]]) => {
      const count = cards.filter((card) => card.importance === tier).length;
      return count >= min && count <= max;
    });
}

function hasValidDeck(cards: SourceCard[], mode: Mode, hand: HandSize) {
  const sorted = cards.slice().sort((a, b) => a.date.localeCompare(b.date));
  const chosen: SourceCard[] = [];
  function enumerate(start: number): boolean {
    if (chosen.length === hand) {
      return meetsTierCounts(chosen, mode, hand) &&
        new Set(chosen.map((card) => card.event_key ?? card.id)).size === hand &&
        chosen.every((card, i) => !i || card.date >= minimumDate(chosen[i - 1].date, gaps[mode]));
    }
    for (let i = start; i <= sorted.length - (hand - chosen.length); i++) {
      if (sorted[i].enabled === false) continue;
      chosen.push(sorted[i]);
      if (enumerate(i + 1)) return true;
      chosen.pop();
    }
    return false;
  }
  return enumerate(0);
}

describe('timeline rule 2', () => {
  it('accepts a labelled tournament edition but rejects an additional bare answer year', () => {
    const zh = 'G2 晋级 IEM 卡托维兹（2017 届）半决赛';
    const en = 'G2 reach the semifinals of IEM Katowice (2017 edition)';
    expect(cardSchema.shape.text_cn.safeParse(zh).success).toBe(true);
    expect(cardSchema.shape.text_en.safeParse(en).success).toBe(true);
    expect(cardSchema.shape.text_cn.safeParse(zh + '，时间为 2017 年').success).toBe(false);
    expect(cardSchema.shape.text_en.safeParse('2017: ' + en).success).toBe(false);
  });
  it.each(handSizes)('draws %i correctly spaced and graded cards in every difficulty', (hand) => {
    const { cards } = manifest.parse(starter);
    const byId = new Map(cards.map((card) => [card.id, card]));
    const historianMixes = new Set<string>();
    for (const mode of difficulties) {
      const seen = new Set<string>();
      for (let seed = 1; seed <= 150; seed++) {
        const deck = draw(cards, 'fixture', mode, undefined, seededRandom(seed), hand);
        expect(deck).toMatchObject({ rule: 2, release: 'fixture', gap: gaps[mode] });
        expect(rulesByHand[hand][mode].size).toBe(hand);
        const dates = deck.cards.map((card) => card.date);
        const sorted = dates.slice().sort();
        expect(dates).toHaveLength(hand);
        expect(dates).not.toEqual(sorted);
        expect(sorted.every((date, i) => !i || date >= minimumDate(sorted[i - 1], gaps[mode]))).toBe(true);
        expect(meetsTierCounts(deck.cards, mode, hand)).toBe(true);
        for (const card of deck.cards) {
          expect(card.importance).toBe(byId.get(card.sourceId)?.importance);
          seen.add(card.sourceId);
        }
        if (mode === 'historian') {
          historianMixes.add(deck.cards.map((card) => card.importance).sort().join(','));
        }
      }
      expect(seen.size).toBeGreaterThan(100);
    }
    expect(historianMixes.size).toBeGreaterThan(4);
  });

  it.each([
    ['historian', '2024-01-31', '2024-02-29', '2024-02-28'],
    ['historian', '2025-01-31', '2025-02-28', '2025-02-27'],
    ['hard', '2024-01-31', '2024-04-30', '2024-04-29'],
    ['normal', '2023-08-31', '2024-02-29', '2024-02-28'],
    ['easy', '2024-08-31', '2025-02-28', '2025-02-27'],
  ] as const)('enforces the %s month-end cutoff', (mode, early, threshold, oneDayShort) => {
    const cards = [
      source('a', early, 'historical'),
      source('b', threshold, 'historical'),
      source('c', '2028-01-01', mode === 'easy' ? 'historical' : 'important'),
      source('d', '2029-01-01', 'important'),
      source('e', '2030-01-01', mode === 'hard' ? 'general' : 'important'),
    ];
    expect(draw(cards, 'fixture', mode).gap).toBe(rules[mode].gap);
    cards[1].date = oneDayShort;
    expect(canDraw(cards, mode)).toBe(false);
    expect(() => draw(cards, 'fixture', mode)).toThrow('GAME_VARIANT_UNAVAILABLE');
  });

  it('finds a valid deck after a misleading candidate defeats shuffled greedy selection', () => {
    const normal = [
      source('a', '2020-01-01', 'historical'),
      source('b', '2020-07-01', 'important'),
      source('c', '2021-01-01', 'important'),
      source('d', '2022-01-01', 'important'),
      source('e', '2023-01-01', 'historical'),
    ];
    const bait = source('bait', '2021-03-01', 'historical');
    const all = [bait, ...normal, source('ref', '2018-01-01', 'reference'), source('unknown', '2017-01-01')];
    const ids = draw(all, 'fixture', 'normal', new Set(['b']), unchangedShuffle).cards.map((card) => card.sourceId);
    expect(ids.sort()).toEqual(normal.map((card) => card.id));

    const alternate = source('f', '2019-01-01', 'important');
    const withoutRecent = draw([bait, alternate, ...normal], 'fixture', 'normal', new Set(['b']), unchangedShuffle);
    expect(withoutRecent.cards.some((card) => card.sourceId === 'b')).toBe(false);

    const expanded = [
      ...normal,
      source('late-historical', '2023-07-01', 'historical'),
      source('late-important', '2024-01-01', 'important'),
    ];
    const seven = draw([bait, ...expanded], 'fixture', 'normal', undefined, unchangedShuffle, 7);
    expect(seven.cards.map((card) => card.sourceId).sort()).toEqual(expanded.map((card) => card.id));
  });

  it('cannot use reports for the same event to fill separate tier quotas', () => {
    const cards = [
      { ...source('a', '2020-01-01', 'historical'), event_key: 'linked' },
      { ...source('b', '2021-01-01', 'historical'), duplicate_group: 'linked' },
      source('c', '2022-01-01', 'important'),
      source('d', '2023-01-01', 'important'),
      source('e', '2024-01-01', 'important'),
      { ...source('f', '2025-01-01', 'historical'), enabled: false },
    ];
    expect(canDraw(cards, 'normal')).toBe(false);
    cards.push({ ...source('g', '2026-01-01', 'historical'), event_key: 'another' });
    expect(canDraw(cards, 'normal')).toBe(true);
    const drawn = draw(cards, 'fixture', 'normal');
    expect(drawn.cards.map((card) => card.sourceId)).toContain('g');
  });

  it.each(handSizes)('agrees with exhaustive %i-card enumeration over dates and duplicate events', (hand) => {
    const random = seededRandom(573);
    const tierOptions = ['historical', 'historical', 'important', 'important', 'general', 'routine', 'reference', undefined] as const;
    const observations = new Set<boolean>();
    for (let fixture = 0; fixture < 90; fixture++) {
      const cards = Array.from({ length: 13 }, (_, n) => {
        const date = new Date(Date.UTC(2020, random(42), 1 + random(28))).toISOString().slice(0, 10);
        return {
          ...source('s' + n, date, tierOptions[random(tierOptions.length)]),
          event_key: 'event' + random(12),
          enabled: random(8) !== 0,
        };
      });
      for (const mode of difficulties) {
        const expected = hasValidDeck(cards, mode, hand);
        observations.add(expected);
        expect(canDraw(cards, mode, hand)).toBe(expected);
        if (expected) expect(draw(cards, 'fixture', mode, undefined, unchangedShuffle, hand).cards).toHaveLength(hand);
      }
    }
    expect(observations.size).toBe(2);
  });

  it('preflights the maximum manifest size even when reports are crowded onto six dates', () => {
    const importance = ['historical', 'important', 'general', 'routine'] as const;
    const repeated = Array.from({ length: 5000 }, (_, n) => ({
      ...source('s' + n, '2020-0' + (n % 6 + 1) + '-01', importance[n % importance.length]),
      event_key: 'shared' + (n % 29),
    }));
    expect(canDraw(repeated, 'historian', 5)).toBe(true);
    expect(canDraw(repeated, 'historian', 7)).toBe(false);
    expect(() => draw(repeated, 'fixture', 'historian', undefined, unchangedShuffle, 7)).toThrow('GAME_VARIANT_UNAVAILABLE');
    repeated[4999].date = '2020-07-01';
    expect(draw(repeated, 'fixture', 'historian', undefined, unchangedShuffle, 7).cards).toHaveLength(7);
  });

  it('rejects a large catalog where the first six months share five event identities', () => {
    const importance = ['historical', 'important', 'general', 'routine'] as const;
    const repeated = Array.from({ length: 5000 }, (_, n) => ({
      ...source('s' + n, '2020-0' + (n % 7 + 1) + '-01', importance[n % importance.length]),
      event_key: 'shared' + (n % 7 === 6 ? 5 + n % 24 : n % 5),
    }));
    expect(canDraw(repeated, 'historian', 5)).toBe(true);
    expect(canDraw(repeated, 'historian', 7)).toBe(false);
    repeated[0].event_key = 'separate';
    expect(canDraw(repeated, 'historian', 7)).toBe(true);
  });

  it('requires all eight combinations for publication and still summarizes the legacy pool', () => {
    const { cards } = manifest.parse(starter);
    const initial = inspectManifest(starter).summary;
    const available = { easy: true, normal: true, hard: true, historian: true };
    const enabled = cards.filter((card) => card.enabled !== false);
    const highest = enabled.filter((card) => card.importance === 'historical' || card.importance === 'important').length;
    const general = enabled.filter((card) => card.importance === 'general').length;
    const routine = enabled.filter((card) => card.importance === 'routine').length;
    expect(initial).toMatchObject({
      rule: 2, easy: highest, normal: highest, hard: highest + general,
      historian: highest + general + routine,
      availabilityByHand: { 5: available, 7: available },
    });
    expect(initial.legacy.normal).toBeLessThanOrEqual(initial.legacy.hard);
    const old = cards.map(({ importance, importance_reason, ...card }) => card);
    const { summary } = inspectManifest({ format: 1, cards: old }, { requirePlayable: false });
    const unavailable = { easy: false, normal: false, hard: false, historian: false };
    expect(summary).toMatchObject({
      availabilityByHand: { 5: unavailable, 7: unavailable },
      legacy: { hard: enabled.length },
      importance: { ungraded: old.length },
    });
    expect(summary.categories).toEqual({});
    expect(summary.first).toBeUndefined();
    expect(summary.last).toBeUndefined();
    expect(() => inspectManifest({ format: 1, cards: old })).toThrow('GAME_VARIANT_UNAVAILABLE');
    expect(() => inspectManifest({ format: 1, cards: [...cards, cards[0]] })).toThrow('VALIDATION_FAILED');
  });

  it('reports which hand sizes fail a preflight even if all short decks work', () => {
    const importance = ['historical', 'important', 'historical', 'important', 'historical', 'important', 'general'] as const;
    const cards = importance.map((tier, n) => source('s' + n, (2000 + n) + '-01-01', tier));
    const read = inspectManifest({ format: 1, cards }, { requirePlayable: false }).summary;
    expect(read.availabilityByHand).toEqual({
      5: { easy: true, normal: true, hard: true, historian: true },
      7: { easy: false, normal: false, hard: true, historian: false },
    });
    expect(() => inspectManifest({ format: 1, cards })).toThrow('GAME_VARIANT_UNAVAILABLE');
    expect(handSize.safeParse(6).success).toBe(false);
  });

  it('grades old seven-card snapshots using their original dates and card keys', () => {
    const deck: Deck = {
      rule: 1,
      release: 'original',
      gap: 0,
      cards: Array.from({ length: 7 }, (_, id) => ({
        key: randomUUID(), sourceId: 'legacy-' + id, cn: '旧题', en: 'Old card', category: 'top20',
        date: '2020-0' + (id + 1) + '-01', kind: 'report', url: null,
      })),
    };
    const order = deck.cards.map((card) => card.key);
    [order[0], order[1]] = [order[1], order[0]];
    expect(submission.safeParse({ order, requestId: randomUUID() }).success).toBe(true);
    expect(grade(deck, order)).toMatchObject({
      score: 5, pairs: 20, totalPairs: 21, mistake: { first: order[1], second: order[0], days: 31 },
    });
  });
});
