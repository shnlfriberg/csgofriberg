import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
const originalUrl = vi.hoisted(() => {
  const old = process.env.DB_URL;
  if (!old?.includes('verification') || !old.endsWith('.sqlite3')) throw Error('ISOLATED_DB_REQUIRED');
  process.env.DB_URL = old.slice(0, -8) + '.timeline-rules.sqlite3';
  return old;
});
afterAll(() => {
  process.env.DB_URL = originalUrl;
});
import { db } from '../../src/db/knex';
import { ensureSchema } from '../../src/db/schema';
import { assertDatabaseReady } from '../../src/db/ready';
import starter from '../../src/timeline-sort/starter.json';
import {
  catalogInfo,
  changeCatalog,
  inspectManifest,
  mergeManifest,
} from '../../src/timeline-sort/catalog';
import { cardOrder, draw, grade, handSizes, manifest, type Deck } from '../../src/timeline-sort/rules';
import { expireSoloGames, dailyDeck, start, submitIn, timelineSolo } from '../../src/timeline-sort/games';
import {
  countActiveTimelinePractice,
  readTimelinePracticeGame,
  readTimelinePracticeSlot,
  saveTimelinePracticeGame,
  TIMELINE_PRACTICE_PRESENCE_KEY,
} from '../../src/timeline-sort/practiceStore';
import { closeRedis, initRedis, redis } from '../../src/redis';
import { summary, replay, dailyBoard, replays, statistics, invalidateDailyBoard } from '../../src/timeline-sort/stats';
import { claimTimeline } from '../../src/timeline-sort/claims';
import sharp from 'sharp';
import { storeThumbnail, checkReferences } from '../../src/timeline-sort/media';
import { career } from '../../src/timeline-sort/career';
import { transaction } from '../../src/card-link/transaction';

const who = () => ({ key: 'g:' + randomUUID(), name: 'Guest', userId: null, guestKey: null });
const ctx = (owner: ReturnType<typeof who>) => ({ owner, header: () => undefined });
const guess = (
  id: string,
  owner: ReturnType<typeof who>,
  order: string[],
  scene: 'practice' | 'daily' = 'practice',
) => transaction((trx) => submitIn(trx, id, owner, scene, { order, requestId: randomUUID() }));
describe('timeline rules, catalog and durable records', () => {
  beforeAll(async () => {
    if (!process.env.DB_URL?.includes('verification')) throw Error('ISOLATED_DB_REQUIRED');
    await ensureSchema();
  }, 30000);
  afterAll(() => db.destroy());
  it('derives playable pools from source importance and applies incremental edits by stable ID', () => {
    const cards = manifest.parse(starter).cards;
    const original = inspectManifest({ format: 1, cards });
    expect(original.summary.importance.ungraded).toBe(0);
    expect(Object.values(original.summary.importance).reduce((sum, n) => sum + n, 0)).toBe(cards.length);
    for (const removed of ['transfer-9830', 'transfer-19815', 'team-og-to-enter-csgo-with-lineup-led-by-alek']) {
      expect(cards.some(card => card.id === removed)).toBe(false);
    }
    const majors = cards.filter(card => card.category === 'major_winner');
    expect(majors.some(card => card.importance === 'historical')).toBe(true);
    expect(original.summary.importance.reference).toBe(0);
    const first = cards.find(card => card.importance === 'important' && card.enabled !== false)!;
    const update = { ...first, importance: 'general' };
    const merged = mergeManifest(cards, { format: 1, cards: [update] });
    const changed = inspectManifest(merged);
    expect(changed.summary.normal).toBe(original.summary.normal - 1);
    expect(changed.summary.hard).toBe(original.summary.hard);
    expect(changed.summary.total).toBe(cards.length);
    expect(merged.cards.filter(card => card.id !== first.id)).toEqual(cards.filter(card => card.id !== first.id));
    expect(inspectManifest(mergeManifest(merged.cards, { format: 1, cards: [update] })).version).toBe(
      changed.version,
    );
    expect(() => mergeManifest(cards, { format: 1, cards: [update, update] })).toThrow();
    expect(() =>
      mergeManifest(cards, { format: 1, cards: [{ ...update, importance: 'other' }] }),
    ).toThrow();
    const old = cards.map(({ importance, importance_reason, ...card }) => card);
    expect(() => inspectManifest({ format: 1, cards: old })).toThrow();
  });
  it.each(handSizes)('draws %i cards from the released bank with the exact quotas and calendar gaps', (hand) => {
    expect(cardOrder.safeParse(Array.from({ length: hand }, () => randomUUID())).success).toBe(true);
    const cards = manifest.parse(starter).cards;
    for (const mode of ['easy', 'normal', 'hard', 'historian'] as const) {
      const gap = { easy: 6, normal: 6, hard: 3, historian: 1 }[mode];
      for (let seed = 1; seed <= 100; seed++) {
        let n = seed;
        const deck = draw(cards, 'sample', mode, new Set(), (max) => {
          n = (Math.imul(1664525, n) + 1013904223) >>> 0;
          return Math.floor((n / 4294967296) * max);
        }, hand);
        const dates = deck.cards.map((c) => c.date);
        expect(deck.rule).toBe(2);
        expect(deck.gap).toBe(gap);
        expect(dates.length).toBe(hand);
        expect(dates).not.toEqual(dates.slice().sort());
        const tiers = deck.cards.map(c => c.importance);
        expect(tiers.every(t => t && ['historical','important','general','routine'].includes(t))).toBe(true);
        const historical = { easy: hand === 5 ? 3 : 4, normal: hand === 5 ? 2 : 3, hard: hand === 5 ? 2 : 3, historian: 2 }[mode];
        expect(tiers.filter(t => t === 'historical')).toHaveLength(historical);
        if (mode === 'historian') expect(tiers.filter(t => t === 'routine').length).toBeLessThanOrEqual(2);
        else {
          expect(tiers.filter(t => t === 'important')).toHaveLength(hand - historical - (mode === 'hard' ? 1 : 0));
          expect(tiers.filter(t => t === 'general')).toHaveLength(mode === 'hard' ? 1 : 0);
        }
        const sorted = dates.slice().sort();
        for (let i = 1; i < sorted.length; i++) {
          const [y, m, d] = sorted[i - 1].split('-').map(Number);
          const min = new Date(
            Date.UTC(y, m - 1 + deck.gap, Math.min(d, new Date(Date.UTC(y, m + deck.gap, 0)).getUTCDate())),
          );
          expect(sorted[i] >= min.toISOString().slice(0, 10)).toBe(true);
        }
      }
    }
  }, 30000);
  it('resumes by identity and difficulty, protects answers, grades and settles once', async () => {
    const a = who(),
      b = who();
    const [v, again] = await Promise.all([start(a, 'normal', 'practice'), start(a, 'normal', 'practice')]);
    expect(again.gameId).toBe(v.gameId);
    expect((await start(a, 'hard', 'practice')).gameId).not.toBe(v.gameId);
    expect(v.cards).toHaveLength(5);
    expect(v.cards.every(c => !('importance' in c) && !('date' in c) && !('url' in c))).toBe(true);
    expect(await db('timeline_games').where({ id: v.gameId }).first()).toBeUndefined();
    const state = await readTimelinePracticeGame(v.gameId);
    expect(state).not.toBeNull();
    const deck: Deck = state!.deck;
    const correct = deck.cards
      .slice()
      .sort((x, y) => x.date.localeCompare(y.date))
      .map((c) => c.key);
    const order = correct.slice();
    [order[0], order[1]] = [order[1], order[0]];
    expect(grade(deck, order)).toMatchObject({ score: 3, pairs: 9, totalPairs: 10 });
    await expect(guess(v.gameId, b, order)).rejects.toMatchObject({ code: 'GAME_NOT_FOUND' });
    await expect(
      guess(
        v.gameId,
        a,
        order.map(() => order[0]),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const [one, two] = await Promise.all([guess(v.gameId, a, order), guess(v.gameId, a, order)]);
    expect(one).toEqual(two);
    expect(one.result.score).toBe(3);
    expect(one.cards.map(c => c.importance)).toEqual(deck.cards.map(c => c.importance));
    expect(await readTimelinePracticeGame(v.gameId)).toBeNull();
    expect(await db('timeline_games').where({ id: v.gameId }).first()).toMatchObject({ id: v.gameId, status: 'finished' });
    await expect(guess(v.gameId, a, correct)).rejects.toMatchObject({ code: 'STALE_ROUND' });
    expect(await summary(a.key)).toMatchObject({ completed: 1, hitRate: 0.6, pairRate: 0.9 });
    expect((await replays(a.key, {}, 1)).items).toHaveLength(1);
    await expect(replay(b.key, v.gameId)).rejects.toMatchObject({ code: 'GAME_NOT_FOUND' });
    const next = await start(a, 'normal', 'practice');
    expect(next.gameId).not.toBe(v.gameId);
    expect(await db('timeline_games').where({ id: next.gameId }).first()).toBeUndefined();
    await timelineSolo.giveup!(ctx(a), next.gameId, {});
    expect(await readTimelinePracticeGame(next.gameId)).toBeNull();
    expect(await db('timeline_games').where({ id: next.gameId }).first()).toMatchObject({ id: next.gameId, status: 'abandoned' });
    expect(await summary(a.key)).toMatchObject({ abandoned: 1, completed: 1 });
    const filter = { mode: 'normal', hand: 5, scene: 'practice' } as const;
    const stats = await statistics(b.key, filter);
    expect(stats).toMatchObject({
      completed: 0, abandoned: 0,
      global: { modes: { practice: 1 }, completed: 1, abandoned: 1, hitRate: 0.6, pairRate: 0.9 },
    });
    expect(await statistics(a.key, filter)).toMatchObject({ completed: 1, global: stats.global });
    for (const change of [{ hand: 7 } as const, { scene: 'daily' }, { mode: 'hard' }]) {
      expect((await statistics(a.key, { ...filter, ...change })).global.completed).toBe(0);
    }
  });
  it('retains a saved solo order for thirty minutes after exit and never renews it on read or exit retry', async () => {
    const a = who(), context = ctx(a);
    const g = await start(a, 'normal', 'practice');
    const order = g.cards.map(c => c.key).reverse();
    const read = () => readTimelinePracticeGame(g.gameId);
    expect(await db('timeline_games').where({ id: g.gameId }).first()).toBeUndefined();
    const t = Date.now(), now = vi.spyOn(Date, 'now').mockReturnValue(t);
    try {
      expect(await timelineSolo.command!(context, g.gameId, { action: 'draft', revision: 0, order })).toEqual({ revision: 1, order });
      now.mockReturnValue(t + 5_000);
      await timelineSolo.exit(context, g.gameId);
      const until = Number((await read())!.expiresAt);
      expect(until).toBe(t + 5_000 + 1_800_000);
      now.mockReturnValue(until - 1);
      expect(await timelineSolo.state(context, g.gameId)).toMatchObject({ draft: { order }, status: 'playing' });
      await timelineSolo.exit(context, g.gameId);
      expect(Number((await read())!.expiresAt)).toBe(until);
      now.mockReturnValue(until);
      await expect(timelineSolo.state(context, g.gameId)).rejects.toMatchObject({ code: 'GAME_NOT_FOUND' });
      await expect(guess(g.gameId, a, order)).rejects.toMatchObject({ code: 'GAME_NOT_FOUND' });
      await expireSoloGames();
      expect(await read()).toBeNull();
      expect(await db('timeline_games').where({ id: g.gameId }).first()).toBeUndefined();
      expect((await start(a, 'normal', 'practice')).gameId).not.toBe(g.gameId);
      expect(await summary(a.key)).toMatchObject({ abandoned: 0, completed: 0 });
    } finally { now.mockRestore(); }
  });
  it('preserves the solo game on failed restart and deals only once for a retried command', async () => {
    const a = who(), context = ctx(a), game = await start(a, 'hard', 'practice', 7);
    const order = game.cards.map(c => c.key).reverse();
    await timelineSolo.command!(context, game.gameId, { action: 'draft', revision: 0, order });
    const restart = () => timelineSolo.command!(context, game.gameId, { action: 'restart' });
    await db('timeline_catalog').where({ id: 1 }).update({ games_enabled: false });
    try {
      await expect(restart()).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
      expect(await start(a, 'hard', 'practice', 7)).toMatchObject({ gameId: game.gameId, draft: { order, revision: 1 } });
    } finally { await db('timeline_catalog').where({ id: 1 }).update({ games_enabled: true }); }
    const [first, second] = await Promise.all([restart(), restart()]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ mode: 'hard', hand: 7, status: 'playing' });
    expect(await summary(a.key)).toMatchObject({ abandoned: 1 });
  });
  it('adds nullable BO results to legacy games and keeps existing decks, answers and readiness', async () => {
    const owner = who();
    const original = await start(owner, 'normal', 'practice');
    await guess(original.gameId, owner, original.cards.map((c) => c.key), 'practice');
    const row = await db('timeline_games').where({ id: original.gameId }).first();
    await db.raw('ALTER TABLE timeline_games DROP COLUMN series_result');
    await expect(assertDatabaseReady()).rejects.toThrow();
    await ensureSchema();
    await ensureSchema();
    await assertDatabaseReady();
    expect(await db('timeline_games').where({ id: original.gameId }).first()).toEqual(row);
  });
  it('pins daily decks across revisions, restores imports and preserves preexisting records', async () => {
    const a = who(),
      b = who(),
      v = await start(a, 'hard', 'daily');
    const initial = await catalogInfo(),
      base = inspectManifest(starter);
    const raw = structuredClone(starter);
    raw.cards[0].text_cn += ' 修订';
    const changed = inspectManifest(raw);
    expect(base.summary.total).toBe(starter.cards.length);
    expect(base.summary.hard).toBe(base.summary.historian - base.summary.importance.routine);
    await expect(
      changeCatalog(changed.version, initial.current.revision - 1, 'test', changed),
    ).rejects.toMatchObject({ code: 'STALE_ROUND' });
    await changeCatalog(changed.version, initial.current.revision, 'test', changed);
    try {
      const other = await start(b, 'hard', 'daily');
      expect(other.cards).toEqual(v.cards);
      expect((await start(b, 'normal', 'practice')).release).toBe(changed.version);
      const finished = await guess(
        v.gameId,
        a,
        v.cards.map((c) => c.key),
        'daily',
      );
      expect((await start(a, 'hard', 'daily')).result).toEqual(finished.result);
      expect(await dailyBoard(v.day!, 'hard')).toEqual(
        expect.arrayContaining([expect.objectContaining({ score: finished.result.score })]),
      );
      await ensureSchema();
      await assertDatabaseReady();
      expect((await replay(a.key, v.gameId)).release).toBe(v.release);
    } finally {
      await changeCatalog(initial.current.version, (await catalogInfo()).current.revision, 'test');
    }
    expect(() => inspectManifest({ ...starter, cards: [...starter.cards, starter.cards[0]] })).toThrow();
  });
  it('opens and settles each new mode in practice and daily, with separately filtered records', async () => {
    const player = who();
    const gameIds = new Set<string>();
    for (const mode of ['easy', 'normal', 'hard', 'historian'] as const) {
      for (const hand of handSizes) {
        const play = await timelineSolo.start(ctx(player), mode, { hand }) as Awaited<ReturnType<typeof start>>;
        const daily = await start(player, mode, 'daily', hand);
        for (const game of [play, daily]) {
          expect(game).toMatchObject({ mode, hand, rule: 2 });
          expect(game.cards).toHaveLength(hand);
          gameIds.add(game.gameId);
          await guess(game.gameId, player, game.cards.map(c => c.key), game === play ? 'practice' : 'daily');
        }
        expect(await summary(player.key, { mode, hand })).toMatchObject({ completed: 2 });
        const { items } = await replays(player.key, { mode, hand }, 1);
        expect(items).toHaveLength(2);
        expect(items.every(row => row.rule === 2 && row.size === hand && row.hand === hand)).toBe(true);
        const board = await dailyBoard(daily.day!, mode, hand);
        expect(board).not.toHaveLength(0);
        expect(board.every(row => row.hand === hand && row.size === hand)).toBe(true);
      }
    }
    expect(gameIds.size).toBe(16);
  });
  it('finishes a saved seven-card daily and keeps its original scoring and leaderboard', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2024-01-13T06:00:00Z'));
      const legacy: Deck = {
        rule: 1, release: 'archived', gap: 1,
        cards: Array.from({ length: 7 }, (_, i) => ({
          key: randomUUID(), sourceId: 'archived-' + i, cn: '旧题面', en: 'Archived card',
          category: 'team_event', date: '201' + i + '-03-15', kind: 'report', url: null,
        })),
      };
      await db('timeline_daily').insert({ slot: '2024-01-13:hard', deck: JSON.stringify(legacy) });
      const player = who();
      const old = await start(player, 'hard', 'daily', 7);
      expect(old.rule).toBe(1);
      expect(old.cards).toHaveLength(7);
      await guess(old.gameId, player, legacy.cards.map(c => c.key), 'daily');
      expect((await replay(player.key, old.gameId)).result).toMatchObject({ score: 7, pairs: 21, totalPairs: 21 });
      expect((await replays(player.key, { mode: 'hard' }, 1)).items[0]).toMatchObject({ rule: 1, size: 7 });
      expect(await dailyBoard('2024-01-13', 'hard', 7)).toContainEqual(expect.objectContaining({ rule: 1, score: 7, size: 7 }));
      expect(await dailyBoard('2024-01-13', 'hard', 5)).toHaveLength(0);
      expect(await dailyDeck(db, '2024-01-13', 'hard', 7)).toEqual(legacy);
      expect((await dailyDeck(db, '2024-01-13', 'hard', 5)).rule).toBe(2);
      expect((await dailyDeck(db, '2024-01-14', 'hard', 7)).rule).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps five- and seven-card daily slots distinct when a guest joins an account', async () => {
    const guest = who();
    const account = { key: 'u:61713', userId: 61713, name: 'Hand claim' };
    const five = await start(account, 'hard', 'daily', 5);
    const seven = await start(guest, 'hard', 'daily', 7);
    await guess(seven.gameId, guest, seven.cards.map(c => c.key), 'daily');
    await claimTimeline(guest.key.slice(2), account.userId, account.name);
    expect((await start(account, 'hard', 'daily', 7)).gameId).toBe(seven.gameId);
    expect((await start(account, 'hard', 'daily', 5)).gameId).toBe(five.gameId);
    expect((await summary(account.key, { hand: 5 })).completed).toBe(0);
    expect((await summary(account.key, { hand: 7 })).completed).toBe(1);
  });
  it('respects account visibility and ban settings on the daily board', async () => {
    const [user] = await db('users')
      .insert({ username: 'timeline-rank-visibility', password_hash: 'test' })
      .returning('id');
    const a = { key: 'u:' + user.id, name: 'Timeline board test', userId: Number(user.id) };
    const g = await start(a, 'normal', 'daily');
    await guess(
      g.gameId,
      a,
      g.cards.map((c) => c.key),
      'daily',
    );
    const listed = async () => (await dailyBoard(g.day!, 'normal')).some((r) => r.name === a.name);
    expect(await listed()).toBe(true);
    await db('users').where({ id: user.id }).update({ leaderboard_hidden: true });
    await invalidateDailyBoard(g.day!, 'normal');
    expect(await listed()).toBe(false);
    await db('users').where({ id: user.id }).update({ leaderboard_hidden: false, banned_at: new Date() });
    await invalidateDailyBoard(g.day!, 'normal');
    expect(await listed()).toBe(false);
    await expect(dailyBoard('2023-12-31', 'normal')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(dailyBoard('2099-01-01', 'normal')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
  it('keeps yesterday submit-able after midnight and ranks only the first completed daily on guest claim', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-27T15:59:55Z'));
      const a = who();
      const yesterday = await start(a, 'normal', 'daily');
      vi.setSystemTime(new Date('2026-11-27T16:00:05Z'));
      const today = await start(a, 'normal', 'daily');
      expect(today.day).toBe('2026-11-28');
      expect(yesterday.day).toBe('2026-11-27');
      await guess(
        yesterday.gameId,
        a,
        yesterday.cards.map((c) => c.key),
        'daily',
      );
      const account = { key: 'u:71813', userId: 71813, name: 'Claim test' };
      const accountAttempt = await start(account, 'normal', 'daily');
      await guess(
        today.gameId,
        a,
        today.cards.map((c) => c.key),
        'daily',
      );
      await claimTimeline(a.key.slice(2), account.userId, account.name);
      expect((await start(account, 'normal', 'daily')).gameId).toBe(today.gameId);
      expect((await db('timeline_games').where({ id: accountAttempt.gameId }).first()).status).toBe(
        'abandoned',
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps approved thumbnails immutable, checks import references and pauses only new starts', async () => {
    const bytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#888' } })
      .png()
      .toBuffer();
    const image = await storeThumbnail(bytes.toString('base64'), 'test');
    expect(await storeThumbnail(bytes.toString('base64'), 'test')).toEqual(image);
    const c = manifest.parse(starter).cards[0];
    await checkReferences([{ ...c, ...image }]);
    await expect(checkReferences([{ ...c, approved_image: '0'.repeat(64) }])).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    const a = who(),
      g = await start(a, 'normal', 'practice');
    await db('timeline_catalog').where({ id: 1 }).update({ games_enabled: false });
    try {
      expect((await start(a, 'normal', 'practice')).gameId).toBe(g.gameId);
      await expect(start(who(), 'normal', 'practice')).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
      expect(
        (
          await guess(
            g.gameId,
            a,
            g.cards.map((c) => c.key),
          )
        ).status,
      ).toBe('finished');
    } finally {
      await db('timeline_catalog').where({ id: 1 }).update({ games_enabled: true });
    }
  });
  it('keeps unlocked pro events private and allows the site guest claim to carry a career forward', async () => {
    const a = who(),
      b = who(),
      v = await start(a, 'normal', 'practice');
    const [player] = await db('players')
      .insert({ nickname: 'timeline-' + randomUUID(), nationality: 'SE', age: 25 })
      .returning('id');
    expect(await db('timeline_games').where({ id: v.gameId }).first()).toBeUndefined();
    const g = (await readTimelinePracticeGame(v.gameId))!;
    const deck: Deck = g.deck;
    deck.cards[0].players = [Number(player.id)];
    await saveTimelinePracticeGame(g);
    await guess(
      v.gameId,
      a,
      deck.cards.map((c) => c.key),
    );
    expect(await career(a, player.id)).toHaveLength(1);
    expect(await career(b, player.id)).toHaveLength(0);
    const revised = await start(a, 'normal', 'practice');
    expect(await db('timeline_games').where({ id: revised.gameId }).first()).toBeUndefined();
    const revisedState = (await readTimelinePracticeGame(revised.gameId))!;
    const revisedDeck: Deck = revisedState.deck;
    revisedDeck.cards[0] = { ...deck.cards[0], key: revisedDeck.cards[0].key, cn: '修订过的事件' };
    await saveTimelinePracticeGame(revisedState);
    await guess(
      revised.gameId,
      a,
      revisedDeck.cards.map((c) => c.key),
    );
    await db('timeline_games')
      .where({ id: v.gameId })
      .update({ finished_at: Date.now() - 60000 });
    expect(await career(a, player.id)).toEqual([expect.objectContaining({ cn: '修订过的事件' })]);
    expect((await replay(a.key, v.gameId)).cards[0].cn).toBe(deck.cards[0].cn);
    const userId = 11177;
    await claimTimeline(a.key.slice(2), userId, 'test');
    expect((await summary('u:' + userId)).completed).toBe(2);
    expect((await summary(a.key)).completed).toBe(0);
    expect((await replay('u:' + userId, v.gameId)).gameId).toBe(v.gameId);
  });
  it('stores active practice games, slots and presence in Redis and settles cleanly to SQL', async () => {
    const connected = await initRedis();
    if (!connected) return;
    try {
      const client = redis()!;
      const a = who(), context = ctx(a);
      const baseline = await countActiveTimelinePractice();
      const [g, resumed] = await Promise.all([start(a, 'normal', 'practice'), start(a, 'normal', 'practice')]);
      expect(resumed.gameId).toBe(g.gameId);
      expect(await db('timeline_games').where({ id: g.gameId }).first()).toBeUndefined();
      expect(await readTimelinePracticeSlot(a.key, 'normal')).toBe(g.gameId);
      expect(await readTimelinePracticeGame(g.gameId)).toMatchObject({ id: g.gameId, owner: a.key, mode: 'normal', size: 5 });
      expect(await countActiveTimelinePractice()).toBe(baseline + 1);
      expect(await client.zScore(TIMELINE_PRACTICE_PRESENCE_KEY(), g.gameId)).not.toBeNull();

      const order = g.cards.map((c) => c.key).reverse();
      expect(await timelineSolo.command!(context, g.gameId, { action: 'draft', revision: 0, order })).toEqual({ revision: 1, order });
      expect(await db('timeline_games').where({ id: g.gameId }).first()).toBeUndefined();

      const restart = () => timelineSolo.command!(context, g.gameId, { action: 'restart' });
      const [r1, r2] = await Promise.all([restart(), restart()]);
      expect(r1).toEqual(r2);
      expect(r1.gameId).not.toBe(g.gameId);
      expect(await readTimelinePracticeGame(g.gameId)).toBeNull();
      expect(await client.zScore(TIMELINE_PRACTICE_PRESENCE_KEY(), g.gameId)).toBeNull();
      expect(await db('timeline_games').where({ id: g.gameId }).first()).toMatchObject({
        status: 'abandoned',
        replacement_id: r1.gameId,
      });
      expect(await readTimelinePracticeSlot(a.key, 'normal')).toBe(r1.gameId);
      expect(await db('timeline_games').where({ id: r1.gameId }).first()).toBeUndefined();
      expect(await countActiveTimelinePractice()).toBe(baseline + 1);

      const submitOrder = r1.cards.map((c) => c.key);
      const [s1, s2] = await Promise.all([guess(r1.gameId, a, submitOrder), guess(r1.gameId, a, submitOrder)]);
      expect(s1).toEqual(s2);
      expect(s1.status).toBe('finished');
      expect(await readTimelinePracticeGame(r1.gameId)).toBeNull();
      expect(await readTimelinePracticeSlot(a.key, 'normal')).toBeNull();
      expect(await client.zScore(TIMELINE_PRACTICE_PRESENCE_KEY(), r1.gameId)).toBeNull();
      expect(await countActiveTimelinePractice()).toBe(baseline);
      expect(await db('timeline_games').where({ id: r1.gameId }).first()).toMatchObject({ id: r1.gameId, status: 'finished' });

      // Expiry cleanup in Redis
      const expiring = await start(a, 'hard', 'practice', 7);
      const state = (await readTimelinePracticeGame(expiring.gameId))!;
      state.expiresAt = Date.now() - 1_000;
      await saveTimelinePracticeGame(state, { updateSlot: true });
      await expireSoloGames();
      expect(await readTimelinePracticeGame(expiring.gameId)).toBeNull();
      expect(await readTimelinePracticeSlot(a.key, 'hard')).toBeNull();
      expect(await client.zScore(TIMELINE_PRACTICE_PRESENCE_KEY(), expiring.gameId)).toBeNull();
      expect(await db('timeline_games').where({ id: expiring.gameId }).first()).toBeUndefined();
    } finally {
      await closeRedis();
    }
  });
});
