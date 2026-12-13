import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { io, type Socket } from 'socket.io-client';
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
const originalUrl = vi.hoisted(() => {
  const old = process.env.DB_URL;
  if (!old?.includes('verification') || !old.endsWith('.sqlite3')) throw Error('ISOLATED_DB_REQUIRED');
  process.env.DB_URL = old.slice(0, -8) + '.timeline-friends.sqlite3';
  return old;
});
afterAll(() => {
  process.env.DB_URL = originalUrl;
});
import { db } from '../../../../server/src/db/knex';
import { ensureSchema } from '../../../../server/src/db/schema';
import { closeRedis, initRedis } from '../../../../server/src/redis';
import * as roomCodes from '../../../../server/src/rooms/kernel/codes';
import { claimOnce } from '../../../../server/src/rooms/kernel/occupancy';
import { upgradeTimelineRoomCodes } from '../../server/roomCodes';
import {
  countActiveTimelineFriend,
  readTimelineRoom,
  saveTimelineRoom,
} from '../../server/roomStore';
import { newSeries } from '../../server/series';
import { config } from '../../../../server/src/config';
import { browserFingerprint } from '../../../../server/src/services/pow';
import { replay, replays, summary } from '../../server/stats';

describe('timeline friends across two Socket.IO servers', () => {
  const children: ChildProcess[] = [],
    sockets: Socket[] = [],
    keys = [randomUUID(), randomUUID(), randomUUID()];
  const agent = 'timeline-drill',
    ip = '192.0.2.119';
  async function instance() {
    const child = fork(path.resolve(__dirname, '../../../../server/test/roomInstance.ts'), ['timeline-sort'], {
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, JWT_SECRET: config.jwtSecret, TRUST_PROXY: 'true' },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    children.push(child);
    return new Promise<number>((resolve, reject) => {
      child.once('message', (m: any) => resolve(m.port));
      child.once('exit', (code) => reject(Error('child exit ' + code)));
    });
  }
  async function connect(port: number, i: number) {
    const cookie =
      'csgofriberg_guest=' +
      jwt.sign({ typ: 'guest', key: keys[i] }, config.jwtSecret, { expiresIn: '1h' }) +
      '; csgofriberg_pow=' +
      jwt.sign(
        {
          typ: 'pow',
          fp: browserFingerprint(agent, ip),
          jti: randomUUID(),
          difficulty: config.powDifficulty,
        },
        config.jwtSecret,
        { expiresIn: '1h' },
      );
    const s = io('http://127.0.0.1:' + port, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { Cookie: cookie, 'User-Agent': agent, 'X-Forwarded-For': ip },
    });
    sockets.push(s);
    await new Promise<void>((resolve, reject) => {
      s.once('connect', resolve);
      s.once('connect_error', reject);
    });
    return s;
  }
  function send(s: Socket, event: string, payload: unknown): Promise<any> {
    return new Promise((resolve, reject) =>
      s.timeout(5000).emit('timeline:' + event, payload, (err: unknown, r: any) => {
        if (err)
          reject(
            Error(
              'timeline:' +
                event +
                ' ' +
                String((payload as { action?: string }).action ?? '') +
                ' ' +
                String(err),
            ),
          );
        else if (!r?.ok) reject(r);
        else resolve(r.data);
      }),
    );
  }
  async function stop(child: ChildProcess) {
    if (!child.connected) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.send('stop');
    await exited;
  }
  let ports: number[] = [];
  beforeAll(async () => {
    if (!process.env.DB_URL?.includes('verification')) throw Error('ISOLATED_DB_REQUIRED');
    await initRedis();
    await ensureSchema();
    await db.raw('pragma journal_mode=WAL');
    ports = [await instance(), await instance()];
  }, 45000);
  afterAll(async () => {
    sockets.forEach((s) => s.disconnect());
    await Promise.all(children.map(stop));
    await closeRedis();
    await db.destroy();
  }, 30000);
  it('releases an expired waiting room before returning GAME_NOT_FOUND', async () => {
    const s = await connect(ports[0], 0), id = randomUUID();
    await send(s, 'create', { id, mode: 'easy' });
    expect(await db('timeline_rooms').where({ id }).first()).toBeUndefined();
    const room = await readTimelineRoom(id);
    expect(room).toBeTruthy();
    expect(await countActiveTimelineFriend()).toBeGreaterThanOrEqual(1);
    await saveTimelineRoom({ ...room!, deadline: Date.now() - 100 });
    await expect(send(s, 'state', { id })).rejects.toMatchObject({ code: 'GAME_NOT_FOUND' });
    expect(await readTimelineRoom(id)).toBeNull();
    expect(await db('timeline_rooms').where({ id }).first()).toBeUndefined();
    const next = await send(s, 'create', { id: randomUUID(), mode: 'easy' });
    await send(s, 'action', { id: next.id, round: next.round, action: 'leave' });
    expect(await readTimelineRoom(next.id)).toBeNull();
    s.disconnect();
  });
  it('upgrades stored invitations once and only accepts the new five-character code', async () => {
    const a = await connect(ports[0], 0), b = await connect(ports[1], 1);
    const id = randomUUID(), code = '0FA1B2C3D4', reservedCode = 'ABCDE';
    const legacyRoom = {
      id,
      code,
      mode: 'easy' as const,
      hand: 5 as const,
      series: newSeries(1),
      phase: 'waiting' as const,
      round: randomUUID(),
      revision: 1,
      deadline: Date.now() + 15 * 60_000,
      seats: [
        {
          key: 'g:' + keys[0],
          name: 'Guest',
          userId: null,
          gameId: null,
          vote: false,
          left: false,
          ready: false,
        },
      ],
    };
    await db('timeline_rooms').insert({
      id,
      code,
      status: legacyRoom.phase,
      deadline: legacyRoom.deadline,
      payload: JSON.stringify(legacyRoom),
    });
    expect((await claimOnce({ game: 'timeline-sort', roomId: id }, ['g:' + keys[0]])).ok).toBe(true);
    await expect(send(b, 'join', { code })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const reservedId = randomUUID();
    await db('timeline_rooms').insert({
      id: reservedId,
      code: reservedCode,
      status: 'closed',
      deadline: 0,
      payload: JSON.stringify({ ...legacyRoom, id: reservedId, code: reservedCode, phase: 'closed' }),
    });
    const randomCode = vi.spyOn(roomCodes, 'randomRoomCode').mockReturnValueOnce(reservedCode);
    try { await upgradeTimelineRoomCodes(db); } finally { randomCode.mockRestore(); }
    const saved = await db('timeline_rooms').where({ id }).first('code', 'payload');
    expect(saved.code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
    expect(JSON.parse(saved.payload)).toEqual({ ...legacyRoom, code: saved.code, revision: legacyRoom.revision + 1 });
    await upgradeTimelineRoomCodes(db);
    expect(await db('timeline_rooms').where({ id }).first('code', 'payload')).toEqual(saved);
    expect(saved.code).not.toBe(reservedCode);
    expect((await send(a, 'state', { id })).code).toBe(saved.code);
    // An old server may issue another long code during the deployment overlap.
    await db('timeline_rooms').where({ id }).update({ code, payload: JSON.stringify({ ...JSON.parse(saved.payload), code }) });
    const restored = await send(a, 'state', { id });
    expect(restored.code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
    const joined = await send(b, 'join', { code: restored.code.toLowerCase() });
    expect(joined.id).toBe(id);
    await send(b, 'action', { id, round: joined.round, action: 'leave' });
    await send(a, 'action', { id, round: joined.round, action: 'leave' });
    a.disconnect();
    b.disconnect();
  });
  it('hides submitted scores, resumes on the other process and rematches only after agreement', async () => {
    const a = await connect(ports[0], 0),
      b = await connect(ports[1], 1),
      outsider = await connect(ports[1], 2);
    const id = randomUUID(),
      r = await send(a, 'create', { id, mode: 'historian', hand: 7, bestOf: 3 });
    expect(await db('timeline_rooms').where({ id }).first()).toBeUndefined();
    expect(await readTimelineRoom(id)).toBeTruthy();
    await expect(send(outsider, 'state', { id })).rejects.toMatchObject({ code: 'GAME_NOT_FOUND' });
    expect(r.code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
    await send(b, 'join', { code: r.code.toLowerCase() });
    await expect(send(outsider, 'join', { code: r.code })).rejects.toMatchObject({ code: 'ROOM_FULL' });
    await send(b, 'action', { id, round: r.round, action: 'ready', wanted: true });
    const first = await send(a, 'action', { id, round: r.round, action: 'start' }),
      second = await send(b, 'state', { id });
    expect(await db('timeline_rooms').where({ id }).first()).toBeUndefined();
    expect(await db('timeline_games').where({ id: first.game.gameId }).first()).toBeUndefined();
    expect(await db('timeline_games').where({ id: second.game.gameId }).first()).toBeUndefined();
    expect(first.game.cards).toEqual(second.game.cards);
    expect(first.game).toMatchObject({ mode: 'historian', rule: 2, gap: 1 });
    expect(first.hand).toBe(7);
    expect(first.game.cards).toHaveLength(7);
    expect(first.game.gameId).not.toBe(second.game.gameId);
    const order = first.game.cards.map((c: any) => c.key);
    const input = {
      id,
      round: first.round,
      action: 'submit',
      gameId: first.game.gameId,
      order,
      requestId: randomUUID(),
    };
    const sealed = await send(a, 'action', input);
    expect(sealed.game.result).toBeNull();
    expect(sealed.players.every((s: any) => s.score === null)).toBe(true);
    expect(await db('timeline_games').where({ id: first.game.gameId }).first()).toBeUndefined();
    expect((await summary('g:' + keys[0])).completed).toBe(0);
    await expect(replay('g:' + keys[0], first.game.gameId)).rejects.toMatchObject({
      code: 'GAME_NOT_FOUND',
    });
    const lost = new Promise((resolve) => children[0].once('exit', resolve));
    children[0].kill();
    await lost;
    const resumed = await connect(ports[1], 0);
    expect((await send(resumed, 'state', { id })).game.status).toBe('sealed');
    const end = await send(b, 'action', { ...input, gameId: second.game.gameId, requestId: randomUUID() });
    expect(end.phase).toBe('finished');
    expect(end.series).toMatchObject({ bestOf: 3, number: 1, wins: [0, 0], status: 'active', roundResult: { outcome: 'tie' } });
    expect(end.players.every((p: any) => p.score !== null)).toBe(true);
    expect((await db('timeline_games').where({ id: first.game.gameId }).first())?.status).toBe('finished');
    expect((await db('timeline_games').where({ id: second.game.gameId }).first())?.status).toBe('finished');
    expect(
      (await send(resumed, 'action', { id, round: first.round, action: 'vote', wanted: true })).phase,
    ).toBe('finished');
    await send(resumed, 'action', { id, round: first.round, action: 'vote', wanted: false });
    await send(b, 'action', { id, round: first.round, action: 'vote', wanted: true });
    const next = await send(resumed, 'action', { id, round: first.round, action: 'vote', wanted: true });
    expect(next.phase).toBe('playing');
    expect(next.series).toMatchObject({ id: first.series.id, number: 2, wins: [0, 0], roundResult: null });
    expect(next.game).toMatchObject({ mode: 'historian', rule: 2, gap: 1 });
    expect(next.game.cards).toHaveLength(7);
    expect(next.round).not.toBe(first.round);
    expect(await db('timeline_games').where({ id: next.game.gameId }).first()).toBeUndefined();
    await expect(send(resumed, 'action', input)).rejects.toMatchObject({ code: 'STALE_ROUND' });
    expect((await replay('g:' + keys[0], first.game.gameId)).result).toBeTruthy();
    const roundB = await send(b, 'state', { id });
    const nextDeck = (await readTimelineRoom(id))!.games![next.game.gameId].deck;
    const sorted = nextDeck.cards.slice().sort((x: any, y: any) => x.date.localeCompare(y.date)).map((c: any) => c.key);
    const displaced = [...sorted.slice(1), sorted[0]];
    const payload = { id, round: next.round, gameId: next.game.gameId, revision: 0, order: sorted };
    await expect(send(outsider, 'draft', payload)).rejects.toMatchObject({ code: 'GAME_NOT_FOUND' });
    await expect(send(b, 'draft', { ...payload, order: displaced })).resolves.toMatchObject({ closed: true });
    await expect(send(resumed, 'draft', { ...payload, order: sorted.map(() => sorted[0]) })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const draft = await send(resumed, 'draft', payload);
    expect(draft.order).toEqual(sorted);
    if (draft.revision > 0) expect(await send(resumed, 'draft', { ...payload, order: displaced })).toEqual(draft);
    expect((await send(resumed, 'state', { id })).game.draft).toEqual(draft);
    expect(roundB.game.draft.order).toEqual(roundB.game.cards.map((c: any) => c.key));
    await send(b, 'action', {
      id,
      round: next.round,
      action: 'submit',
      gameId: roundB.game.gameId,
      order: displaced,
      requestId: randomUUID(),
    });
    expect(await send(b, 'draft', { ...payload, gameId: roundB.game.gameId })).toMatchObject({ closed: true });
    const saved = (await readTimelineRoom(id))!;
    await saveTimelineRoom({ ...saved, deadline: Date.now() - 1 });
    const timed = await send(b, 'state', { id });
    expect(timed.phase).toBe('finished');
    expect(timed.game.status).toBe('finished');
    expect(timed.game.result.score).toBe(0);
    expect(timed.game.result.autoSubmitted).toBeUndefined();
    expect(timed.players.map((s: any) => s.score)).toEqual([7, 0]);
    expect(timed.series).toMatchObject({ wins: [1, 0], status: 'active', roundResult: { outcome: 'win', winner: 0 } });
    expect((await replay('g:' + keys[0], next.game.gameId)).result).toMatchObject({ order: sorted, autoSubmitted: true });
    expect(await send(resumed, 'draft', { ...payload, revision: draft.revision, order: displaced })).toMatchObject({ closed: true });
    await send(resumed, 'action', { id, round: next.round, action: 'vote', wanted: true });
    const thirdB = await send(b, 'action', { id, round: next.round, action: 'vote', wanted: true });
    const thirdA = await send(resumed, 'state', { id });
    const deck = (await readTimelineRoom(id))!.games![thirdA.game.gameId].deck;
    const correct = deck.cards.slice().sort((x: any, y: any) => x.date.localeCompare(y.date)).map((c: any) => c.key);
    const shifted = [...correct.slice(1), correct[0]];
    const moves = { id, round: thirdA.round, action: 'submit', gameId: thirdA.game.gameId, order: correct, requestId: randomUUID() };
    await Promise.all([send(resumed, 'action', moves), send(b, 'action', { ...moves, gameId: thirdB.game.gameId, order: shifted })]);
    const clinch = await send(resumed, 'action', moves);
    expect(clinch.series).toMatchObject({ number: 3, wins: [2, 0], winner: 0, status: 'won' });
    expect((await replays('g:' + keys[1], {}, 1)).items[0]).toMatchObject({ series: { wins: [2, 0], side: 1, status: 'won' } });
    await send(resumed, 'action', { id, round: thirdA.round, action: 'vote', wanted: true });
    const fresh = await send(b, 'action', { id, round: thirdA.round, action: 'vote', wanted: true });
    expect(fresh.series).toMatchObject({ bestOf: 3, number: 1, wins: [0, 0], status: 'active' });
    expect(fresh.series.id).not.toBe(first.series.id);
    const freshRoom = (await readTimelineRoom(id))!;
    await saveTimelineRoom({ ...freshRoom, deadline: Date.now() - 1 });
    const [autoA, autoB] = await Promise.all([send(resumed, 'state', { id }), send(b, 'state', { id })]);
    for (const view of [autoA, autoB]) {
      expect(view.game.status).toBe('finished');
      expect(view.game.result.autoSubmitted).toBe(true);
      expect(view.game.result.order).toEqual(fresh.game.cards.map((c: any) => c.key));
      expect(view.series).toMatchObject({ wins: [0, 0], roundResult: { outcome: 'tie' } });
    }
    await send(resumed, 'action', { id, round: fresh.round, action: 'vote', wanted: true });
    const dual = await send(b, 'action', { id, round: fresh.round, action: 'vote', wanted: true });
    const dualA = await send(resumed, 'state', { id });
    const dualDeck = (await readTimelineRoom(id))!.games![dual.game.gameId].deck;
    const byDate = dualDeck.cards.slice().sort((x: any, y: any) => x.date.localeCompare(y.date)).map((c: any) => c.key);
    const offByOne = [byDate[byDate.length - 1], ...byDate.slice(0, -1)];
    await Promise.all([
      send(resumed, 'draft', { id, round: dual.round, gameId: dualA.game.gameId, revision: 0, order: offByOne }),
      send(b, 'draft', { id, round: dual.round, gameId: dual.game.gameId, revision: 0, order: byDate }),
    ]);
    const dualRoom = (await readTimelineRoom(id))!;
    await saveTimelineRoom({ ...dualRoom, deadline: Date.now() - 1 });
    const expired = await send(b, 'state', { id });
    expect(expired.players.map((s: any) => s.score)).toEqual([0, 7]);
    expect(expired.series).toMatchObject({ wins: [0, 1], roundResult: { outcome: 'win', winner: 1 } });
    expect((await replay('g:' + keys[0], dualA.game.gameId)).result).toMatchObject({ autoSubmitted: true, order: offByOne });
    expect(expired.game.result).toMatchObject({ autoSubmitted: true, order: byDate });
    await send(resumed, 'action', { id, round: dual.round, action: 'vote', wanted: true });
    const last = await send(b, 'action', { id, round: dual.round, action: 'vote', wanted: true });
    await send(resumed, 'action', { id, round: last.round, action: 'leave' });
    const forfeit = await send(b, 'state', { id });
    expect(forfeit.series).toMatchObject({ wins: [0, 1], winner: 1, status: 'forfeit', roundResult: { outcome: 'interrupted' } });
    expect(forfeit.game.status).toBe('cancelled');
    await send(b, 'action', { id, round: last.round, action: 'leave' });
    expect(await readTimelineRoom(id)).toBeNull();
    expect(await db('timeline_rooms').where({ id }).first()).toBeUndefined();
  }, 45000);
});
