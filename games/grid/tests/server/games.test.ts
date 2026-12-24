import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../server/src/db/knex';
import { gridPlayerList, playerPhoto } from '../../server/playerList';
import { ensureSchema } from '../../../../server/src/db/schema';
import { assertDatabaseReady } from '../../../../server/src/db/ready';
import { fingerprint, transaction } from '../../../../server/src/db/transaction';
import { expireGridPractice, prepareDaily, gridSolo, detail, dailyDistribution, archive, summary, gridRosterCacheStats } from '../../server/games';
import { countActiveGridPractice, GRID_PRACTICE_PRESENCE_KEY, readGridPracticeGame, readGridPracticeSlot } from '../../server/practiceStore';
import { closeRedis, initRedis, redis } from '../../../../server/src/redis';
import { SINGLE_GAME_TTL_SECONDS } from '../../../../server/src/services/singleGameStore';
import { buildRoster, change, emptyEdition, prepare, type Edition } from '../../server/catalog';
import { claimGrid } from '../../server/claim';
import { career, replayPage, statistics } from '../../server/stats';
import { getPlayerPerformance } from '../../../../server/src/services/playerPerformance';
import { dayAt, generate, headerKey, type Puzzle } from '../../server/rules';

const oldUrl = vi.hoisted(() => {
  const old = process.env.DB_URL;
  if (
    process.env.GRID_TEST_PG === '1' &&
    process.env.DB_CLIENT === 'pg' &&
    old &&
    /^\/grid_regression(?:_[a-z0-9]+)?$/.test(new URL(old).pathname) &&
    new URL(old).hostname === '127.0.0.1'
  )
    return old;
  if (!old?.includes('verification') || !old.endsWith('.sqlite3')) throw Error('Isolated database required');
  process.env.DB_URL = old.slice(0, -8) + '.grid.sqlite3';
  return old;
});
const guest = () => {
  const guestKey = randomUUID();
  return { owner: { key: 'g:' + guestKey, name: 'Guest', userId: null, guestKey }, header: () => undefined };
};
type Ctx = ReturnType<typeof guest>;
type View = {
  gameId: string;
  day: string;
  headers: object[];
  score: number;
  finished: boolean;
  guessCount: number;
  version: number;
  rosterVersion: string;
  expiresAt: number | null;
  answers?: number[][];
};
const start = async (w: Ctx, mode = 'practice') => (await gridSolo.start(w, mode, {})) as View;
const submit = async (w: Ctx, g: View, cell: number, playerId: number, requestId = randomUUID()) =>
  (await gridSolo.guess!(w, g.gameId, { cell, playerId, version: g.version, requestId })) as View;
const finish = async (w: Ctx, g: View) =>
  (await gridSolo.giveup!(w, g.gameId, { version: g.version, requestId: randomUUID() })) as View;
async function puzzle(gameId: string): Promise<Puzzle> {
  const practice = await readGridPracticeGame(gameId);
  if (practice) return practice.puzzle;
  const row = await db('grid_games as g')
    .join('grid_puzzles as p', 'p.id', 'g.puzzle')
    .where('g.id', gameId)
    .first('p.payload');
  return JSON.parse(row.payload);
}
describe('Grid single-player games', () => {
  beforeAll(async () => {
    await ensureSchema();
    await ensureSchema();
    await assertDatabaseReady();
    for (let i = 0; i < 60; i++) {
      await db('players').insert({
        id: 1000 + i,
        nickname: 'GridPlayer' + i,
        nationality: 'country' + (i % 5),
        team: i % 4 ? 'active' : '退役',
        age: 25,
        role: i % 3 ? 'AWPer' : 'Rifler',
        major_championships: i % 4,
        major_appearances: i % 19,
      });
      await db('player_difficulties').insert(
        (i < 30 ? ['normal', 'beginner'] : ['normal']).map((difficulty_key) => ({
          player_id: 1000 + i,
          difficulty_key,
        })),
      );
    }
  }, 30000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await db.destroy();
    process.env.DB_URL = oldUrl;
  });
  it('uses one China clue and answer set for regional nationality labels', async () => {
    await db('players').insert([
      { id: 2001, nickname: 'GridHK', nationality: '中国香港', age: 22 },
      { id: 2002, nickname: 'GridTW', nationality: 'Taiwan', age: 23 },
      { id: 2003, nickname: 'GridCN', nationality: '中国', age: 25 },
    ]);
    await db('player_difficulties').insert(
      [2001, 2002, 2003].map((player_id) => ({ player_id, difficulty_key: 'normal' })),
    );
    const { frozen } = await buildRoster(db, emptyEdition());
    expect(Object.keys(frozen.groups['country|中国'])).toEqual(
      expect.arrayContaining(['2001', '2002', '2003']),
    );
    expect(frozen.groups['country|中国香港']).toBeUndefined();
    expect(frozen.groups['country|Taiwan']).toBeUndefined();
  });
  it('matches both classic target rosters and keeps simultaneous rounds distinct', async () => {
    const { refreshPlayerCache, getDifficultyPlayers } = await import('../../../../server/src/services/playerCache');
    await refreshPlayerCache();
    const ctx = guest();
    const before = gridRosterCacheStats();
    for (const mode of ['practice', 'daily']) {
      const games = [];
      for (const difficulty of ['beginner', 'normal'] as const) {
        const g = (await gridSolo.start(ctx, mode, { difficulty })) as View;
        const { payload } = await db('grid_rosters').where({ hash: g.rosterVersion }).first('payload');
        expect(fingerprint(JSON.parse(payload))).toBe(g.rosterVersion);
        expect(JSON.parse(payload).groups).toHaveProperty('country|country0');
        expect(g).not.toHaveProperty('people');
        expect((await gridPlayerList(g.rosterVersion)).players.map((p) => p.id).sort()).toEqual(
          getDifficultyPlayers(difficulty)
            .map((p) => p.id)
            .sort(),
        );
        expect(await gridSolo.start(ctx, mode, { difficulty })).toMatchObject({ gameId: g.gameId });
        games.push(g);
      }
      expect(games[0].gameId).not.toBe(games[1].gameId);
      await expect(submit(ctx, games[0], 0, 1059)).rejects.toThrow('VALIDATION_FAILED');
    }
    expect(gridRosterCacheStats()).toMatchObject({ entries: 2, builds: before.builds + 2, hits: before.hits + 2 });
  });
  it('requires both clues to narrow the answer set at all nine intersections', async () => {
    let seed = 71;
    const draw = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };
    for (const level of ['beginner', 'normal'] as const) {
      const { pool, frozen } = await buildRoster(db, emptyEdition(), level);
      for (let i = 0; i < 25; i++) {
        const board = generate(pool, null, [], draw);
        board.answers.forEach((ids, cell) => {
          const col = board.headers[cell % 3], row = board.headers[3 + Math.floor(cell / 3)];
          for (const h of [row, col])
            expect(ids.length).toBeLessThan(Object.keys(frozen.groups[headerKey(h)]).length);
          if (row.kind === 'appearances') expect(col.kind).not.toBe('appearances');
          if (row.kind === 'role') expect(col.kind).not.toBe('role');
          expect(ids.length).toBeGreaterThan(0);
        });
      }
    }
  });
  it('resumes the owner, withholds solutions until settlement and counts each accepted guess once', async () => {
    const who = guest(),
      g = await start(who),
      p = await puzzle(g.gameId);
    expect(await start(who)).toMatchObject({ gameId: g.gameId, guessCount: 0 });
    expect(g.answers).toBeUndefined();
    await expect(detail(who.owner.key, 0, { id: g.gameId })).rejects.toThrow('GAME_NOT_FINISHED');
    await expect(gridSolo.state(guest(), g.gameId)).rejects.toThrow('GAME_NOT_FOUND');
    const miss = (await gridPlayerList(g.rosterVersion)).players.find((v) => !p.answers[0].includes(v.id))!.id,
      req = randomUUID();
    const wrong = await submit(who, g, 0, miss, req);
    expect(wrong).toMatchObject({ guessCount: 1, score: 0 });
    expect(await submit(who, g, 0, miss, req)).toEqual(wrong);
    await expect(submit(who, g, 0, p.answers[0][0], req)).rejects.toThrow('STALE_ROUND');
    await expect(submit(who, g, 0, p.answers[0][0])).rejects.toThrow('STALE_ROUND');
    const correct = await submit(who, wrong, 0, p.answers[0][0]);
    expect(correct).toMatchObject({ score: 1, guessCount: 2 });
    await expect(submit(who, correct, 0, p.answers[0][0])).rejects.toThrow('STALE_ROUND');
    const ended = await finish(who, correct);
    expect(ended.answers).toEqual(p.answers);
    expect((await detail(who.owner.key, 0, { id: g.gameId })).answers[0].reasons).toHaveLength(2);
    expect((await start(who)).gameId).not.toBe(g.gameId);
  });
  it.each(['practice', 'daily'])('allows unlimited retries on a %s grid and seals the result on completion or surrender', async (mode) => {
    const w = guest();
    const difficulty = mode === 'practice' ? 'normal' : 'beginner';
    const resume = () => gridSolo.start(w, mode, { difficulty }) as Promise<View>;
    let g = await resume();
    const p = await puzzle(g.gameId);
    const repeats = p.answers.flat().filter((id, i, a) => a.indexOf(id) !== i);
    for (let cell = 0; cell < 7; cell++)
      g = await submit(w, g, cell, p.answers[cell].find((id) => repeats.includes(id)) ?? p.answers[cell][0]);
    const miss = (await gridPlayerList(g.rosterVersion)).players.find(person => !p.answers[7].includes(person.id))!;
    for (let count = 8; count <= 18; count++) {
      g = await submit(w, g, 7, miss.id);
      expect(g).toMatchObject({ finished: false, score: 7, guessCount: count });
      expect(g.answers).toBeUndefined();
    }
    expect(await gridSolo.state(w, g.gameId)).toEqual(g);
    await gridSolo.exit(w, g.gameId);
    const resumed = await resume();
    expect(resumed).toMatchObject({ gameId: g.gameId, score: 7, guessCount: 18, finished: false });
    expect((await career(w.owner.key)).personal.played).toBe(0);
    if (mode === 'practice') {
      expect(await db('grid_games').where({ id: g.gameId }).first()).toBeUndefined();
    }
    g = await submit(w, resumed, 7, p.answers[7][0]);
    expect(g).toMatchObject({ finished: false, score: 8, guessCount: 19 });
    const ended = mode === 'practice' ? await submit(w, g, 8, p.answers[8][0]) : await finish(w, g);
    expect(ended).toMatchObject({ finished: true, score: mode === 'practice' ? 9 : 8, answers: p.answers });
    expect(ended).toHaveProperty('guesses.length', mode === 'practice' ? 20 : 19);
    if (mode === 'practice') {
      const settledRow = await db('grid_games').where({ id: ended.gameId }).first();
      expect(Boolean(settledRow?.finished)).toBe(true);
      expect(settledRow?.slot).toBeNull();
    }
    expect(await submit(w, ended, 8, p.answers[8][0])).toEqual(ended);
    expect((await career(w.owner.key)).personal.played).toBe(1);
  });
  it('counts scored boards across difficulties and keeps paged history and replays scoped to their owner', async () => {
    const who = guest(), owner = who.owner.key;
    const priorDaily = await db('grid_games').where({ mode: 'daily', difficulty: 'beginner', finished: true })
      .whereNotNull('slot').count({ n: '*' }).first();
    const active = await start(who), board = await puzzle(active.gameId);
    const miss = (await gridPlayerList(active.rosterVersion)).players.find(p => !board.answers[0].includes(p.id))!.id, hit = board.answers[0][0];
    const wrong = await submit(who, active, 0, miss);
    const correct = await submit(who, wrong, 0, hit);
    expect(correct).not.toHaveProperty('guesses');
    const result = await finish(who, correct);
    expect(result).toMatchObject({ guesses: [
      { cell: 0, playerId: miss, correct: false }, { cell: 0, playerId: hit, correct: true },
    ] });
    const original = await db('grid_games').where({ id: active.gameId }).first();
    const additional = Array.from({ length: 19 }, (_, i) => ({
      ...original, id: randomUUID(), owner, difficulty: 'beginner', score: 9, created_at: Number(original.created_at) + i + 1,
    }));
    await db('grid_games').insert(additional);
    expect(await replayPage(owner, 'all', 'practice', 1)).toMatchObject({ hasNext: false });
    const today = await gridSolo.start(who, 'daily', { difficulty: 'beginner' }) as View;
    await finish(who, today);
    await start(who); // A new unfinished board does not count.
    const all = await summary(owner, 'all');
    expect(all.personal).toEqual({ played: 21, perfect: 19, best: 9, average: 172 / 21 });
    const outsider = guest().owner.key;
    const practice = await statistics(outsider, 'beginner', 'practice');
    expect(practice.personal.played).toBe(0);
    expect(practice.global).toMatchObject({ played: 19, best: 9, perfect: 19, average: 9 });
    expect(practice.global).not.toHaveProperty('streak');
    expect((await statistics(owner, 'beginner', 'practice')).personal.played).toBe(19);
    const dailyStats = await statistics(owner, 'beginner', 'daily');
    expect(dailyStats.personal.played).toBe(1);
    expect(dailyStats.global.played).toBe(Number(priorDaily?.n) + 1);
    expect((await statistics(owner, 'all', 'practice')).global.played).toBeGreaterThan(19);
    expect((await getPlayerPerformance(who.owner)).grid).toEqual(all.personal);
    expect((await career(owner, 'normal')).personal).toMatchObject({ played: 1, best: 1 });
    const first = await replayPage(owner, 'all', undefined, 1), second = await replayPage(owner, 'all', undefined, 2);
    expect(first.hasNext).toBe(true);
    expect(second.hasNext).toBe(false);
    expect(new Set([...first.items, ...second.items].map(row => row.id)).size).toBe(21);
    expect(await replayPage(owner, 'beginner', 'daily', 1)).toMatchObject({ items: [{ id: today.gameId }] });
    expect((await career(guest().owner.key)).personal.played).toBe(0);
  });
  it('renews practice on a guess, explicit exit or return, and expires idle games without a result', async () => {
    const t0 = Date.now(), ttl = SINGLE_GAME_TTL_SECONDS * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      const who = guest(), g = await start(who);
      const id = g.gameId;
      expect(await db('grid_games').where({ id }).first()).toBeUndefined();
      expect(g.expiresAt).toBe(t0 + ttl);
      clock.mockReturnValue(t0 + 1000);
      expect(await start(who)).toMatchObject({ gameId: id, expiresAt: g.expiresAt });
      const key = randomUUID(), pid = (await puzzle(id)).answers[0][0];
      const guessed = await submit(who, g, 0, pid, key);
      expect(guessed.expiresAt).toBe(t0 + 1000 + ttl);
      expect(await db('grid_games').where({ id }).first()).toBeUndefined();
      clock.mockReturnValue(t0 + 2000);
      expect(await submit(who, g, 0, pid, key)).toEqual(guessed);
      await gridSolo.exit(who, id);
      clock.mockReturnValue(t0 + 3000);
      await gridSolo.exit(who, id);
      expect(await gridSolo.state(who, id)).toMatchObject({ expiresAt: t0 + 2000 + ttl });
      expect(await start(who)).toMatchObject({ gameId: id, expiresAt: t0 + 3000 + ttl, guessCount: 1 });
      clock.mockReturnValue(t0 + 3000 + ttl);
      await expect(gridSolo.state(who, id)).rejects.toThrow('GAME_NOT_FOUND');
      await expect(finish(who, guessed)).rejects.toThrow('GAME_NOT_FOUND');
      await expect(submit(who, guessed, 1, pid)).rejects.toThrow('GAME_NOT_FOUND');
      const next = await start(who);
      expect(next.gameId).not.toBe(id);
      expect(await db('grid_games').where({ id: next.gameId }).first()).toBeUndefined();
      clock.mockReturnValue(next.expiresAt!);
      await expireGridPractice(db);
      expect(await db('grid_games').where({ id: next.gameId }).first()).toBeUndefined();
      await claimGrid(who.owner.guestKey, 112);
      expect((await summary('u:112')).totals).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
  it('restarts the same difficulty once, closes stale tabs, and preserves settled results and daily attempts', async () => {
    const who = guest();
    const begin = (mode: string) => gridSolo.start(who, mode, { difficulty: 'beginner' }) as Promise<View>;
    const first = await begin('practice'), daily = await begin('daily');
    const restart = (g: View) => gridSolo.command!(who, g.gameId, { action: 'restart', version: g.version }) as Promise<View>;
    const guessed = await submit(who, first, 0, (await puzzle(first.gameId)).answers[0][0]);
    await expect(restart(first)).rejects.toThrow('STALE_ROUND');
    const [next, retry] = await Promise.all([restart(guessed), restart(guessed)]);
    expect(next).toEqual(retry);
    expect(next.gameId).not.toBe(first.gameId);
    expect(next).toMatchObject({ difficulty: 'beginner', guessCount: 0 });
    await expect(finish(who, guessed)).rejects.toThrow('GAME_NOT_FOUND');
    expect(await db('grid_games').where({ id: first.gameId }).first()).toBeUndefined();
    expect((await summary(who.owner.key, 'beginner')).totals).toEqual([]);
    const end = await finish(who, next);
    expect(Boolean((await db('grid_games').where({ id: end.gameId }).first())?.finished)).toBe(true);
    const after = await restart(end);
    expect(after.gameId).not.toBe(end.gameId);
    expect(await db('grid_games').where({ id: after.gameId }).first()).toBeUndefined();
    expect(await gridSolo.state(who, end.gameId)).toEqual(end);
    await expect(restart(daily)).rejects.toThrow('GAME_VARIANT_UNAVAILABLE');
    const dailyMove = await submit(who, daily, 0, (await puzzle(daily.gameId)).answers[0][0]);
    await gridSolo.exit(who, daily.gameId);
    expect(await begin('daily')).toEqual(dailyMove);
    const dailyEnd = await finish(who, dailyMove);
    expect(await finish(who, dailyMove)).toEqual(dailyEnd);
    expect(await begin('daily')).toMatchObject({ gameId: daily.gameId, finished: true, score: 1, expiresAt: null });
    expect((await summary(who.owner.key, 'beginner')).days).toBe(1);
  });
  it('shares one daily board, resolves concurrent starts and claims a guest only once', async () => {
    const w = guest(),
      other = guest(),
      [a, b, c] = await Promise.all([start(w, 'daily'), start(w, 'daily'), start(other, 'daily')]);
    expect(a.gameId).toBe(b.gameId);
    expect(a.headers).toEqual(c.headers);
    expect(c.gameId).not.toBe(a.gameId);
    const answers = (await puzzle(a.gameId)).answers;
    const attempts = await Promise.allSettled([
      submit(w, a, 0, answers[0][0]),
      submit(w, a, 1, answers[1][0]),
    ]);
    expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await finish(w, attempts.find((r) => r.status === 'fulfilled')!.value);
    const dest = { ...guest(), owner: { ...guest().owner, key: 'u:77' } };
    const previous = await start(dest, 'daily');
    await claimGrid(w.owner.guestKey, 77);
    expect(await claimGrid(w.owner.guestKey, 77)).toBe(0);
    expect((await start(dest, 'daily')).gameId).toBe(a.gameId);
    await expect(gridSolo.state(dest, previous.gameId)).rejects.toThrow('GAME_NOT_FOUND');
    expect((await summary(dest.owner.key)).days).toBe(1);
    expect((await dailyDistribution(a.day)).total).toBe(1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86400000);
    try {
      expect(await gridSolo.state(other, c.gameId)).toMatchObject({ finished: true, score: 0 });
      expect((await archive(c.day, other.owner.key)).headers).toEqual(c.headers);
      expect((await start(other, 'daily')).day).toBe(dayAt());
    } finally {
      clock.mockRestore();
    }
  });
  it('keeps manual edits, media references and catalog revisions consistent', async () => {
    const owner = guest(), oldGame = await start(owner);
    const frozen = await puzzle(oldGame.gameId);
    const portrait = 'b'.repeat(64);
    await db('grid_media').insert({ hash: portrait, bytes: Buffer.from('test fixture') });
    const f = {
      key: 'role:igl',
      value: 1,
      source: 'https://example.org/grid',
      checked: '2026-12-10',
      evidence: 'in-game leader',
    };
    const patch: Edition = {
      ...emptyEdition(),
      players: [{ id: 1000, nickname: 'GridPlayer0', portrait, facts: [f] }],
    };
    const result = await transaction((k) => change(k, patch, 0, true, true, 'test'));
    const restored = (await gridSolo.state(owner, oldGame.gameId)) as View;
    expect(restored).not.toHaveProperty('people');
    expect((await gridPlayerList(restored.rosterVersion)).players.find(p => p.id === 1000))
      .toEqual({ id: 1000, nickname: 'GridPlayer0', hasPhoto: true });
    expect(await playerPhoto(1000, restored.rosterVersion)).toBe(portrait);
    expect(restored.guessCount).toBe(oldGame.guessCount);
    expect(await puzzle(oldGame.gameId)).toEqual(frozen);
    const conflicting = { ...patch, players: [{ ...patch.players[0], facts: [{ ...f, value: 0 }] }] };
    expect((await prepare(db, conflicting, false, result.version)).conflicts).toMatchObject([
      { reason: 'manual' },
    ]);
    await expect(transaction((k) => change(k, patch, 0, true, true, 'test'))).rejects.toThrow('STALE_ROUND');
    await expect(
      prepare(db, { ...patch, teamImages: { Team: 'a'.repeat(64) } }, true, result.version),
    ).rejects.toThrow('GRID_MEDIA_MISSING');
    const hidden = await prepare(
      db,
      { ...patch, players: [{ ...patch.players[0], facts: [{ ...f, withdrawn: true }] }] },
      true,
      result.version,
    );
    expect(hidden.edition.players[0].facts[0]).toMatchObject({ withdrawn: true, manual: true });
  });
  it('prepares both daily archives without creating a player result', async () => {
    const when = Date.now() + 2 * 86400000,
      day = dayAt(when);
    await Promise.all([prepareDaily(when), prepareDaily(when)]);
    const boards = await db('grid_puzzles').where({ day }).orderBy('difficulty').select('id', 'difficulty');
    expect(boards.map((b) => b.difficulty)).toEqual(['beginner', 'normal']);
    await prepareDaily(when);
    expect(await db('grid_puzzles').where({ day }).orderBy('difficulty').select('id', 'difficulty')).toEqual(
      boards,
    );
    expect(await db('grid_games').where({ day })).toHaveLength(0);
  });
  it('stores active practice state and presence in Redis until settled', async () => {
    const connected = await initRedis();
    try {
      const who = guest();
      const baseCount = await countActiveGridPractice();
      const g = await start(who);
      expect(await db('grid_games').where({ id: g.gameId }).first()).toBeUndefined();
      expect(await readGridPracticeSlot(who.owner.key, 'normal')).toBe(g.gameId);
      expect(await countActiveGridPractice()).toBe(baseCount + 1);
      if (connected && redis()) {
        expect(await redis()!.zScore(GRID_PRACTICE_PRESENCE_KEY(), g.gameId)).toBe(g.expiresAt);
      }

      const p = await puzzle(g.gameId);
      const guessed = await submit(who, g, 0, p.answers[0][0]);
      expect(await db('grid_games').where({ id: g.gameId }).first()).toBeUndefined();

      const restart = (v: View) =>
        gridSolo.command!(who, v.gameId, { action: 'restart', version: v.version }) as Promise<View>;
      const [next, retry] = await Promise.all([restart(guessed), restart(guessed)]);
      expect(next).toEqual(retry);
      expect(next.gameId).not.toBe(g.gameId);
      expect(await readGridPracticeSlot(who.owner.key, 'normal')).toBe(next.gameId);
      expect(await countActiveGridPractice()).toBe(baseCount + 1);
      expect(await db('grid_games').where({ id: g.gameId }).first()).toBeUndefined();
      if (connected && redis()) {
        expect(await redis()!.zScore(GRID_PRACTICE_PRESENCE_KEY(), g.gameId)).toBeNull();
        expect(await redis()!.zScore(GRID_PRACTICE_PRESENCE_KEY(), next.gameId)).toBe(next.expiresAt);
      }

      const settled = await finish(who, next);
      expect(settled.finished).toBe(true);
      expect(await readGridPracticeGame(next.gameId)).toBeNull();
      expect(await readGridPracticeSlot(who.owner.key, 'normal')).toBeNull();
      expect(await countActiveGridPractice()).toBe(baseCount);
      const row = await db('grid_games').where({ id: next.gameId }).first();
      expect(Boolean(row?.finished)).toBe(true);
      expect(row?.slot).toBeNull();
      expect(await gridSolo.owns(next.gameId, who.owner)).toBe(true);
      expect(await gridSolo.owns(g.gameId, who.owner)).toBe(false);
    } finally {
      if (connected) await closeRedis();
    }
  });
});
