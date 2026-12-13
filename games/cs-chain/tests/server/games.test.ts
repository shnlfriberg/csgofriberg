import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import { db } from '../../../../server/src/db/knex';
import { ensureSchema } from '../../../../server/src/db/schema';
import { assertDatabaseReady } from '../../../../server/src/db/ready';
import { fingerprint, transaction } from '../../../../server/src/db/transaction';
import { activateEdition, buildRoster, type Edition } from '../../../grid/server/catalog';
import { buildCatalog, defaults, publish } from '../../server/catalog';
import {
  chainPlayerList,
  chainSolo,
  createGame,
  finishedReplay,
  gameState,
  claimChain,
  expireSolo,
} from '../../server/games';
import {
  createRoom,
  joinRoom,
  checkDeadline,
  isMember,
  act,
  view,
  queue,
  cancelQueue,
} from '../../server/rooms';
import {
  CHAIN_ROOMS_PRESENCE_KEY,
  CHAIN_SOLO_PRESENCE_KEY,
  countActiveChainRooms,
  countActiveChainSolo,
  deleteActiveChainGame,
  readActiveChainGame,
  readActiveChainRoom,
  readActiveChainRoster,
  saveActiveChainGame,
  saveActiveChainRoom,
} from '../../server/activeStore';
import { lookupOccupancy } from '../../../../server/src/rooms/kernel/occupancy';
import { attachPresence, detachPresence, watchScope } from '../../../../server/src/rooms/kernel/presence';
import { instanceAliveKey, instanceId } from '../../../../server/src/rooms/kernel/instance';
import { career, operations, statistics } from '../../server/stats';
import { invalidateCached } from '../../../../server/src/services/queryCache';
import { closeRedis, initRedis, redis } from '../../../../server/src/redis';

const old = vi.hoisted(() => {
  const path = process.env.DB_URL!;
  if (
    process.env.DB_CLIENT === 'pg' &&
    new URL(path).hostname === '127.0.0.1' &&
    new URL(path).pathname === '/chain_regression'
  )
    return path;
  if (!path?.includes('verification') || !path.endsWith('.sqlite3'))
    throw Error('Isolated chain database required');
  process.env.DB_URL = path.slice(0, -8) + '.chain.sqlite3';
  return path;
});
function guest() {
  const guestKey = randomUUID();
  return { owner: { key: 'g:' + guestKey, userId: null, guestKey, name: 'Guest' }, header: () => undefined };
}
function canReachRedis(url: string | undefined): Promise<boolean> {
  if (!url) return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      const parsed = new URL(url);
      const socket = net.createConnection({
        host: parsed.hostname || '127.0.0.1',
        port: Number(parsed.port) || 6379,
      });
      const finish = (ok: boolean) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(300);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
    } catch {
      resolve(false);
    }
  });
}

describe('CS chain authoritative games', () => {
  beforeAll(async () => {
    await ensureSchema();
    await ensureSchema();
    await assertDatabaseReady();
    for (let i = 0; i < 34; i++)
      await db('players').insert({
        id: i + 1200,
        nickname: 'Chain' + i,
        nationality: i < 31 ? '丹麦' : '巴西',
        age: 25,
        role: 'AWPer',
        is_enabled: i !== 33,
      });
    await db('player_difficulties').insert(
      Array.from({ length: 34 }, (_, i) => ({
        player_id: 1200 + i, difficulty_key: i === 32 ? 'beginner' : 'normal',
      })),
    );
    // Two separately named records represent the same real competitor; an identical nickname stem alone means nothing.
    for (const i of [1200, 1230])
      await db('card_careers').insert({
        player_id: i,
        revision: 1,
        payload: JSON.stringify({ personKey: 'lp:one', tenures: [] }),
      });
    const catalog = await buildCatalog(db, defaults);
    expect(catalog.topics.find((t) => t.key === 'country:丹麦')?.members).toHaveLength(30);
    const options = {
      ...defaults,
      disabled: catalog.topics.filter((t) => t.key !== 'country:丹麦').map((t) => t.key),
    };
    await transaction(async (k) => publish(k, await buildCatalog(k, options), 'test', 0));
  }, 30000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await db.destroy();
    process.env.DB_URL = old;
  });
  it('resumes solo, filters disabled, preserves clock on misses and replays, then settles zero or full', async () => {
    const ctx = guest(),
      open = () => chainSolo.start(ctx, 'practice', {}) as ReturnType<typeof gameState>;
    const g = await open();
    expect((await open()).gameId).toBe(g.gameId);
    expect(g).not.toHaveProperty('roster');
    const roster = (await chainPlayerList(db, g.gameId, ctx.owner.key)).players;
    expect(roster).toHaveLength(g.eligibleCount);
    expect(roster.some(p => p.id === 1232 || p.id === 1233)).toBe(false);
    await expect(chainPlayerList(db, g.gameId, guest().owner.key)).rejects.toThrow('GAME_NOT_FOUND');
    const move = (id: number, turn: number, requestId = randomUUID()) =>
      transaction((k) => gameState(k, g.gameId, ctx.owner.key, { playerId: id, turn, requestId }));
    const rid = randomUUID();
    expect((await move(1231, 0)).feedback).toBe('wrong');
    expect((await move(1200, 0, rid)).deadline).toBe(g.deadline);
    expect((await move(1200, 0, rid)).seats[0].score).toBe(1);
    expect((await move(1230, 1)).feedback).toBe('repeat');
    await db('players').where({ id: 1229 }).update({ is_enabled: false });
    await expect(chainSolo.start(guest(), 'practice', {})).rejects.toMatchObject({ code: 'CHAIN_NO_TOPIC' });
    await db('players').where({ id: 1229 }).update({ is_enabled: true });
    expect((await move(1229, 1)).feedback).toBe('unavailable');
    expect((await chainPlayerList(db, g.gameId, ctx.owner.key)).players.some(p => p.id === 1229)).toBe(false);
    let v = g;
    for (let n = 1; n < 29; n++) v = await move(1200 + n, n);
    expect(v.end).toBe('full');
    expect(v.seats[0].score).toBe(29);
    const fresh = await open();
    expect((await chainPlayerList(db, fresh.gameId, ctx.owner.key)).players.some(p => p.id === 1229)).toBe(true);
    expect(await db('chain_games').where({ id: fresh.gameId }).first()).toBeUndefined();
    const activeFresh = (await readActiveChainGame(fresh.gameId))!;
    expect(activeFresh).not.toBeNull();
    activeFresh.deadline = Date.now();
    await saveActiveChainGame(activeFresh);
    await expireSolo();
    expect(Boolean((await db('chain_games').where({ id: fresh.gameId }).first())?.finished)).toBe(true);
    expect(await readActiveChainGame(fresh.gameId)).toBeNull();
    await claimChain(ctx.owner.guestKey, 444);
    expect((await career('u:444')).solo).toMatchObject({ played: 2, best: 29, average: 14.5, full: 1 });
  });
  it('charges only the current clock, enforces turns and handles a deadline at equality', async () => {
    const seats = [guest().owner, guest().owner],
      id = await transaction((k) => createGame(k, 'match', seats, randomUUID()));
    let v = await transaction((k) => gameState(k, id, seats[0].key));
    const first = v.active,
      other = 1 - first;
    const now = v.serverTime + 500;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const request = { turn: 0, playerId: 1201, requestId: randomUUID() };
      v = await transaction((k) => gameState(k, id, seats[first].key, request));
      expect(v.active).toBe(other);
      expect(v.deadline).toBe(now + 60000);
      expect(v.seats[first].remaining).toBeLessThan(60000);
      await expect(
        transaction((k) => gameState(k, id, seats[first].key, { ...request, requestId: randomUUID() })),
      ).rejects.toMatchObject({ code: 'STALE_ROUND' });
      v = await transaction((k) =>
        gameState(k, id, seats[other].key, { turn: 1, playerId: 1231, requestId: randomUUID() }),
      );
      expect(v.feedback).toBe('wrong');
      expect((await transaction((k) => gameState(k, id, seats[first].key))).moves).toHaveLength(1);
      clock.mockReturnValue(v.deadline);
      v = await transaction((k) =>
        gameState(k, id, seats[other].key, { turn: 1, playerId: 1202, requestId: randomUUID() }),
      );
      expect(v.end).toBe('timeout');
      expect(v.seats[first].outcome).toBe('win');
      expect(v.seats[other].score).toBe(0);
      const stats = await statistics(seats[first].key, 'match');
      expect(stats.match).toMatchObject({ games: 1, played: 1, win: 1, winRate: 1 });
      expect(stats.global.match).toMatchObject({ games: 1, played: 2, win: 1, loss: 1, average: 0.5, winRate: 0.5 });
      expect(stats.global.solo.played).toBe(0);
      expect((await statistics(seats[other].key, 'match')).match.loss).toBe(1);
      expect((await statistics(seats[other].key, 'friend')).global.match.played).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });
  it.each(['solo', 'friend', 'match'] as const)('settles the fifth miss once in %s and preserves the final score', async scene => {
    const owners = scene === 'solo' ? [guest().owner] : [guest().owner, guest().owner];
    const id = await transaction(k => createGame(k, scene, owners, null));
    const read = (side: number) => transaction(k => gameState(k, id, owners[side].key));
    let state = await read(0);
    expect(state.seats.map(s => s.lives)).toEqual(owners.map(() => 5));
    const guess = (side: number, playerId: number, turn: number, requestId = randomUUID()) =>
      transaction(k => gameState(k, id, owners[side].key, { playerId, turn, requestId }));
    const first = state.active;
    state = await guess(first, 1200, 0);
    const side = state.active;
    // The alias of the accepted player is a repeat for either participant.
    const request = randomUUID();
    const retries = await Promise.all([guess(side, 1230, 1, request), guess(side, 1230, 1, request)]);
    expect(retries.map(r => [r.feedback, r.seats[side].lives])).toEqual([['repeat', 4], ['repeat', 4]]);
    expect((await guess(side, 1233, 1)).seats[side].lives).toBe(4);
    const other = owners.length === 2 ? 1 - side : side;
    if (other !== side) {
      const peer = await read(other);
      expect(peer.seats[side].lives).toBe(4);
      expect(peer.moves.map(m => m.verdict)).toEqual(['correct']);
    }
    for (let left = 3; left >= 0; left--) {
      state = await guess(side, 1231, 1);
      expect(state.seats[side].lives).toBe(left);
      expect(state.finished).toBe(left === 0);
    }
    expect(state.end).toBe('outOfLives');
    expect(state.seats[first].score).toBe(1);
    expect(state.seats[side].outcome).toBe(scene === 'solo' ? 'outOfLives' : 'loss');
    if (other !== side) expect((await read(other)).seats[other]).toMatchObject({ outcome: 'win', lives: 5 });
    expect((await guess(side, 1201, 1)).seats).toEqual(state.seats);
    expect(await db('chain_moves').where({ game_id: id })).toHaveLength(6);
    const stats = await career(owners[other].key);
    expect(stats[scene].played).toBe(1);
    if (scene !== 'solo') expect(stats[scene].win).toBe(1);
    const next = await transaction(k => createGame(k, scene, owners, null, state));
    expect((await transaction(k => gameState(k, next, owners[side].key))).seats.map(s => s.lives)).toEqual(owners.map(() => 5));
  });
  it('keeps games started under the original clock-only rules playable and replayable', async () => {
    const owner = guest().owner;
    const id = await transaction(k => createGame(k, 'solo', [owner], null));
    const active = (await readActiveChainGame(id))!;
    const roster = (await readActiveChainRoster(id))!;
    expect(active).not.toBeNull();
    const position: Record<string, unknown> = { ...active.position, roster };
    delete position.startingLives;
    await deleteActiveChainGame(active);
    await db('chain_games').insert({
      id: active.id,
      version: active.version,
      topic: active.topic,
      scene: active.scene,
      room_id: active.roomId,
      slot: owner.key,
      created_at: active.createdAt,
      deadline: active.deadline,
      finished: false,
      payload: JSON.stringify(position),
    });
    await db('chain_seats').insert({
      game_id: active.id,
      side: 0,
      name: owner.name,
      owner: owner.key,
      career_owner: owner.key,
      score: 0,
      outcome: null,
    });
    for (let i = 0; i < 5; i++) {
      const state = await transaction(k => gameState(k, id, owner.key, { playerId: 1231, turn: 0, requestId: randomUUID() }));
      expect(state).toMatchObject({ finished: false, maxLives: null, seats: [{ lives: null }] });
    }
    await db('chain_games').where({ id }).update({ deadline: Date.now() });
    expect((await transaction(k => gameState(k, id, owner.key))).end).toBe('timeout');
  });
  it('applies simultaneous retries once and rejects a stale hand in a race', async () => {
    const owners = [guest().owner, guest().owner];
    const id = await transaction((k) => createGame(k, 'friend', owners, randomUUID()));
    const initial = await transaction((k) => gameState(k, id, owners[0].key));
    const key = owners[initial.active].key;
    const command = { playerId: 1201, turn: 0, requestId: randomUUID() };
    const guess = () => transaction((k) => gameState(k, id, key, command));
    const replies = await Promise.all([guess(), guess()]);
    expect(replies.every((v) => v.turn === 1 && v.seats[initial.active].score === 1)).toBe(true);
    const other = owners[1 - initial.active].key;
    const submit = (playerId: number) =>
      transaction((k) => gameState(k, id, other, { turn: 1, playerId, requestId: randomUUID() }));
    const race = await Promise.allSettled([submit(1202), submit(1203)]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(race.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((await transaction((k) => gameState(k, id, key))).moves).toHaveLength(2);
  });

  it('reserves five digits atomically, retries a collision, transfers the host and releases an expired code', async () => {
    const a = guest().owner,
      b = guest().owner,
      c = guest().owner;
    const id = await createRoom(a, randomUUID(), () => '00042');
    let draws = 0;
    const second = await createRoom(c, randomUUID(), () => (draws++ === 0 ? '00042' : '00043'));
    expect(draws).toBe(2);
    expect(await joinRoom(b, '00042')).toBe(id);
    await expect(joinRoom(guest().owner, '000420')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(Number((await db('chain_rooms').count({ n: '*' }).first())?.n ?? 0)).toBe(0);
    const r = (await readActiveChainRoom(id))!;
    expect(r).not.toBeNull();
    await act(a, { id, round: r.round, action: 'leave' });
    expect(await lookupOccupancy(a.key)).toBeNull();
    expect((await readActiveChainRoom(id))!.seats[0].key).toBe(b.key);
    const remaining = (await readActiveChainRoom(id))!;
    remaining.until = Date.now() - 1;
    await saveActiveChainRoom(remaining);
    await checkDeadline(id);
    expect(await isMember(id, b.key)).toBe(false);
    const reused = await createRoom(a, randomUUID(), () => '00042');
    expect(reused).not.toBe(id);
    await expect(act(b, { id, round: r.round, action: 'ready', wanted: true })).rejects.toMatchObject({
      code: 'GAME_NOT_FOUND',
    });
    for (const roomId of [reused, second]) {
      const saved = (await readActiveChainRoom(roomId))!;
      await act(saved.seats[0], { id: roomId, round: saved.round, action: 'leave' });
    }
  });
  it('draws when both players exhaust the answers', async () => {
    const seats = [guest().owner, guest().owner],
      id = await transaction((k) => createGame(k, 'friend', seats, randomUUID()));
    let v = await transaction((k) => gameState(k, id, seats[0].key));
    for (let i = 0; i < 30; i++)
      v = await transaction((k) =>
        gameState(k, id, seats[v.active].key, { turn: i, playerId: 1200 + i, requestId: randomUUID() }),
      );
    expect(v.end).toBe('full');
    expect(v.seats.map((s) => s.outcome)).toEqual(['draw', 'draw']);
  });
  it('uses published Grid role history in new games while preserving the opening answers of existing games', async () => {
    await transaction(async (k) => {
      const fact = {
        key: 'role:leader', value: 1, checked: '2026-12-11',
        evidence: 'Appointed in-game leader', source: 'https://example.org/roster',
      };
      const edition: Edition = {
        format: 1, teamAliases: {}, roleAliases: { leader: 'igl' },
        players: Array.from({ length: 34 }, (_, i) => ({
          id: 1200 + i, nickname: 'Chain' + i,
          facts: [{ ...fact, withdrawn: i === 0 || i === 30 }],
        })),
      };
      async function useGridVersion(revision: number) {
        const version = fingerprint(edition);
        await k('grid_editions').insert({ version, payload: JSON.stringify(edition), actor: 'test', created_at: 1 });
        await activateEdition(k, version, revision, 'test');
        return version;
      }
      await useGridVersion(1);
      const catalog = await buildCatalog(k, defaults);
      const topic = catalog.topics.find((t) => t.key === 'role:igl')!;
      expect(topic.enabled).toBe(true);
      expect(topic.members).toHaveLength(30);
      const options = { ...defaults, disabled: catalog.topics.filter((t) => t !== topic).map((t) => t.key) };
      await publish(k, await buildCatalog(k, options), 'test', 1);
      const owner = guest().owner;
      const oldGame = await createGame(k, 'solo', [owner], null);
      edition.players[0].facts = [fact];
      const source = await useGridVersion(2);
      const grid = await buildRoster(k, edition, 'normal');
      const next = await buildCatalog(k, options);
      const expected = next.people.filter((p) => p.ids.some((id) => grid.frozen.groups['role|igl'][id]));
      expect(next.topics.find((t) => t.key === 'role:igl')?.members).toEqual(expected.map((p) => p.key));
      expect(expected).toHaveLength(31);
      const ids = next.people.flatMap((p) => p.ids);
      expect(ids).not.toContain(1232);
      expect(ids).not.toContain(1233);
      const guess = { playerId: 1200, turn: 0, requestId: randomUUID() };
      expect((await gameState(k, oldGame, owner.key, guess)).feedback).toBe('wrong');
      const owners = [guest().owner, guest().owner];
      const id = await createGame(k, 'friend', owners, randomUUID());
      const fresh = await gameState(k, id, owners[0].key);
      expect((await gameState(k, id, owners[fresh.first].key, guess)).feedback).toBe('correct');
      expect(await k('chain_games').where({ id }).first()).toBeUndefined();
      const activeGame = await readActiveChainGame(id);
      expect(activeGame).not.toBeNull();
      const snapshot = await k('chain_editions').where({ version: activeGame!.version }).first('payload');
      expect(JSON.parse(snapshot.payload).source).toBe(source);
    });
  });

  it('keeps active solo, rooms, multiplayer games and queue out of SQL until settlement', async () => {
    const connected = (await canReachRedis(process.env.REDIS_URL)) ? await initRedis() : false;
    const client = connected ? redis() : null;
    if (client) {
      await client.set(instanceAliveKey(instanceId), 'test', { PX: 30_000 });
    }
    try {
      const countSql = async (table: string) => Number((await db(table).count({ n: '*' }).first())?.n ?? 0);
      const baseGames = await countSql('chain_games');
      const baseSeats = await countSql('chain_seats');
      const baseMoves = await countSql('chain_moves');
      const baseRooms = await countSql('chain_rooms');
      const baseQueue = await countSql('chain_queue');
      const baseSoloPresence = await countActiveChainSolo();
      const baseRoomPresence = await countActiveChainRooms();

      // 1. Active solo game: 0 SQL writes while active
      const soloCtx = guest();
      const solo = (await chainSolo.start(soloCtx, 'practice', {})) as Awaited<ReturnType<typeof gameState>>;
      await chainSolo.guess!(soloCtx, solo.gameId, { playerId: 1200, turn: 0, requestId: randomUUID() });
      expect(await countSql('chain_games')).toBe(baseGames);
      expect(await countSql('chain_seats')).toBe(baseSeats);
      expect(await countSql('chain_moves')).toBe(baseMoves);
      expect(await readActiveChainGame(solo.gameId)).not.toBeNull();
      expect(await readActiveChainRoster(solo.gameId)).not.toBeNull();
      expect(await countActiveChainSolo()).toBe(baseSoloPresence + 1);
      if (client) {
        expect(await client.zScore(CHAIN_SOLO_PRESENCE_KEY(), solo.gameId)).not.toBeNull();
      }
      await invalidateCached('chain:operations:v1');
      expect((await operations()).solo).toBeGreaterThanOrEqual(1);

      // 2. Matchmaking queue: 0 SQL writes
      const [rankedUser] = await db('users')
        .insert({
          username: 'chain-queue-' + randomUUID().slice(0, 8),
          password_hash: 'test',
          email: 'chain-' + randomUUID().slice(0, 8) + '@example.org',
          email_verified_at: new Date(),
        })
        .returning('id');
      const rankedOwner = { key: 'u:' + rankedUser.id, name: 'Ranked', userId: Number(rankedUser.id) };
      const ticket = randomUUID();
      expect(await queue(rankedOwner, ticket, false)).toEqual({ queued: true });
      expect(await countSql('chain_queue')).toBe(baseQueue);
      await invalidateCached('chain:operations:v1');
      expect((await operations()).queue).toBeGreaterThanOrEqual(1);
      await cancelQueue(rankedOwner.key, ticket);
      await invalidateCached('chain:operations:v1');
      expect((await operations()).queue).toBe(0);

      // 3. Friend room + active multiplayer game: 0 SQL writes until settlement
      const p1 = guest().owner;
      const p2 = guest().owner;
      const roomId = await createRoom(p1, randomUUID());
      const createdRoom = (await readActiveChainRoom(roomId))!;
      expect(createdRoom.code).toMatch(/^\d{5}$/);
      expect(await joinRoom(p2, createdRoom.code!)).toBe(roomId);
      expect(await countSql('chain_rooms')).toBe(baseRooms);
      expect(await countActiveChainRooms()).toBe(baseRoomPresence + 1);
      if (client) {
        expect(await client.zScore(CHAIN_ROOMS_PRESENCE_KEY(), roomId)).not.toBeNull();
      }
      await invalidateCached('chain:operations:v1');
      expect((await operations()).waiting).toBeGreaterThanOrEqual(1);

      const sock1 = 'sock-' + randomUUID();
      const sock2 = 'sock-' + randomUUID();
      const scope = watchScope('cs-chain', roomId);
      await attachPresence(sock1, p1.key, scope);
      await attachPresence(sock2, p2.key, scope);
      try {
        const waitingView = await view(roomId, p1);
        await act(p2, { id: roomId, round: waitingView.round, action: 'ready', wanted: true });
        await act(p1, { id: roomId, round: waitingView.round, action: 'start' });
        const playingView = await view(roomId, p1);
        expect(playingView.phase).toBe('playing');
        const mpGameId = playingView.game!.gameId;
        expect(await countSql('chain_games')).toBe(baseGames);
        expect(await countSql('chain_seats')).toBe(baseSeats);
        expect(await countSql('chain_moves')).toBe(baseMoves);
        expect(await countSql('chain_rooms')).toBe(baseRooms);
        await invalidateCached('chain:operations:v1');
        expect((await operations()).playing).toBeGreaterThanOrEqual(1);

        const firstSide = playingView.game!.active;
        const firstPlayer = firstSide === 0 ? p1 : p2;
        const secondPlayer = firstSide === 0 ? p2 : p1;
        let eligibilityReads = 0;
        const countEligibility = ({ sql }: { sql: string }) => {
          if (sql.includes('chain_eligibility')) eligibilityReads++;
        };
        db.on('query', countEligibility);
        const move1 = await act(firstPlayer, {
          id: roomId,
          round: playingView.round,
          action: 'guess',
          gameId: mpGameId,
          guess: { playerId: 1200, turn: 0, requestId: randomUUID() },
        }, true).finally(() => db.off('query', countEligibility));
        expect(move1).toMatchObject({ feedback: 'correct', view: { id: roomId, game: { gameId: mpGameId, turn: 1, feedback: null } } });
        expect(eligibilityReads).toBe(1);
        expect(await countSql('chain_games')).toBe(baseGames);
        expect(await countSql('chain_moves')).toBe(baseMoves);

        // 5 repeats by secondPlayer trigger outOfLives settlement
        for (let i = 0; i < 5; i++) {
          const miss = await act(secondPlayer, {
            id: roomId,
            round: playingView.round,
            action: 'guess',
            gameId: mpGameId,
            guess: { playerId: 1200, turn: 1, requestId: randomUUID() },
          });
          expect(miss).toEqual({ feedback: 'repeat' });
        }

        const finishedView = await view(roomId, p1);
        expect(finishedView.phase).toBe('finished');
        expect(finishedView.game!.end).toBe('outOfLives');
        expect(await readActiveChainGame(mpGameId)).toBeNull();
        expect(await readActiveChainRoster(mpGameId)).toBeNull();
        expect(await countActiveChainRooms()).toBe(baseRoomPresence);
        if (client) {
          expect(await client.zScore(CHAIN_ROOMS_PRESENCE_KEY(), roomId)).toBeNull();
        }

        // Settled multiplayer game persisted to SQL with roster & moves
        const settledMp = await db('chain_games').where({ id: mpGameId }).first();
        expect(Boolean(settledMp?.finished)).toBe(true);
        expect(JSON.parse(settledMp.payload).roster.length).toBeGreaterThan(0);
        expect(await db('chain_seats').where({ game_id: mpGameId })).toHaveLength(2);
        expect(await db('chain_moves').where({ game_id: mpGameId })).toHaveLength(6);
        const replay = await finishedReplay(mpGameId, p1.key);
        expect(replay.finished).toBe(true);
        expect(replay.end).toBe('outOfLives');

        // Clean up room
        await act(p1, { id: roomId, round: finishedView.round, action: 'leave' });
        expect(await readActiveChainRoom(roomId)).toBeNull();
      } finally {
        await detachPresence(sock1, scope);
        await detachPresence(sock2, scope);
      }

      // 4. Overdue solo game -> operations().overdue -> expireSolo settles to SQL & cleans Redis
      const activeSolo = (await readActiveChainGame(solo.gameId))!;
      activeSolo.deadline = Date.now() - 1_000;
      await saveActiveChainGame(activeSolo);
      await invalidateCached('chain:operations:v1');
      expect((await operations()).overdue).toBeGreaterThanOrEqual(1);
      await expireSolo();
      expect(await readActiveChainGame(solo.gameId)).toBeNull();
      expect(await readActiveChainRoster(solo.gameId)).toBeNull();
      expect(await countActiveChainSolo()).toBe(baseSoloPresence);
      if (client) {
        expect(await client.zScore(CHAIN_SOLO_PRESENCE_KEY(), solo.gameId)).toBeNull();
      }
      const settledSolo = await db('chain_games').where({ id: solo.gameId }).first();
      expect(Boolean(settledSolo?.finished)).toBe(true);
      expect(JSON.parse(settledSolo.payload).roster.length).toBeGreaterThan(0);
      expect(await db('chain_seats').where({ game_id: solo.gameId })).toHaveLength(1);
      expect(await db('chain_moves').where({ game_id: solo.gameId })).toHaveLength(1);
      expect((await finishedReplay(solo.gameId, soloCtx.owner.key)).end).toBe('timeout');
    } finally {
      if (client) await client.del(instanceAliveKey(instanceId)).catch(() => {});
      if (connected) await closeRedis();
    }
  });
});
