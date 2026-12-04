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
import { db } from '../../src/db/knex';
import { ensureSchema } from '../../src/db/schema';
import * as roomCodes from '../../src/rooms/kernel/codes';
import { upgradeTimelineRoomCodes } from '../../src/timeline-sort/roomCodes';
import { config } from '../../src/config';
import { browserFingerprint } from '../../src/services/pow';
import { replay, replays, summary } from '../../src/timeline-sort/stats';

describe('timeline friends across two Socket.IO servers', () => {
  const children: ChildProcess[] = [],
    sockets: Socket[] = [],
    keys = [randomUUID(), randomUUID(), randomUUID()];
  const agent = 'timeline-drill',
    ip = '192.0.2.119';
  async function instance() {
    const child = fork(path.resolve(__dirname, '../card-link/instance.ts'), ['timeline-sort'], {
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
    await ensureSchema();
    await db.raw('pragma journal_mode=WAL');
    ports = [await instance(), await instance()];
  }, 45000);
  afterAll(async () => {
    sockets.forEach((s) => s.disconnect());
    await Promise.all(children.map(stop));
    await db.destroy();
  }, 30000);
  it('releases an expired waiting room before returning GAME_NOT_FOUND', async () => {
    const s = await connect(ports[0], 0), id = randomUUID();
    await send(s, 'create', { id, mode: 'easy' });
    const row = await db('timeline_rooms').where({ id }).first();
    const room = { ...JSON.parse(row.payload), deadline: Date.now() - 100 };
    await db('timeline_rooms').where({ id }).update({ deadline: room.deadline, payload: JSON.stringify(room) });
    await expect(send(s, 'state', { id })).rejects.toMatchObject({ code: 'GAME_NOT_FOUND' });
    expect(await db('timeline_rooms').where({ id }).first('status')).toEqual({ status: 'closed' });
    const next = await send(s, 'create', { id: randomUUID(), mode: 'easy' });
    await send(s, 'action', { id: next.id, round: next.round, action: 'leave' });
    s.disconnect();
  });
  it('upgrades stored invitations once and only accepts the new five-character code', async () => {
    const a = await connect(ports[0], 0), b = await connect(ports[1], 1);
    const id = randomUUID(), code = '0FA1B2C3D4';
    await send(a, 'create', { id, mode: 'easy' });
    const row = await db('timeline_rooms').where({ id }).first('payload');
    await db('timeline_rooms').where({ id }).update({ code, payload: JSON.stringify({ ...JSON.parse(row.payload), code }) });
    await expect(send(b, 'join', { code })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const reservedId = randomUUID(), reservedCode = JSON.parse(row.payload).code;
    await db('timeline_rooms').insert({ id: reservedId, code: reservedCode, status: 'closed', deadline: 0,
      payload: JSON.stringify({ ...JSON.parse(row.payload), id: reservedId, code: reservedCode, phase: 'closed' }) });
    const randomCode = vi.spyOn(roomCodes, 'randomRoomCode').mockReturnValueOnce(reservedCode);
    try { await upgradeTimelineRoomCodes(db); } finally { randomCode.mockRestore(); }
    const saved = await db('timeline_rooms').where({ id }).first('code', 'payload');
    expect(saved.code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
    const before = JSON.parse(row.payload);
    expect(JSON.parse(saved.payload)).toEqual({ ...before, code: saved.code, revision: before.revision + 1 });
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
    await expect(send(outsider, 'state', { id })).rejects.toMatchObject({ code: 'GAME_NOT_FOUND' });
    expect(r.code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
    await send(b, 'join', { code: r.code.toLowerCase() });
    await expect(send(outsider, 'join', { code: r.code })).rejects.toMatchObject({ code: 'ROOM_FULL' });
    await send(b, 'action', { id, round: r.round, action: 'ready', wanted: true });
    const first = await send(a, 'action', { id, round: r.round, action: 'start' }),
      second = await send(b, 'state', { id });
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
    await expect(send(resumed, 'action', input)).rejects.toMatchObject({ code: 'STALE_ROUND' });
    expect((await replay('g:' + keys[0], first.game.gameId)).result).toBeTruthy();
    const roundB = await send(b, 'state', { id });
    const nextDeck = JSON.parse((await db('timeline_games').where({ id: next.game.gameId }).first()).deck);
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
    const saved = await db('timeline_rooms').where({ id }).first(),
      p = JSON.parse(saved.payload);
    p.deadline = Date.now() - 1;
    await db('timeline_rooms')
      .where({ id })
      .update({ deadline: p.deadline, payload: JSON.stringify(p) });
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
    const deck = JSON.parse((await db('timeline_games').where({ id: thirdA.game.gameId }).first()).deck);
    const correct = deck.cards.sort((x: any, y: any) => x.date.localeCompare(y.date)).map((c: any) => c.key);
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
    const freshRow = await db('timeline_rooms').where({ id }).first();
    const freshRoom = JSON.parse(freshRow.payload);
    freshRoom.deadline = Date.now() - 1;
    await db('timeline_rooms').where({ id }).update({ deadline: freshRoom.deadline, payload: JSON.stringify(freshRoom) });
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
    const dualDeck = JSON.parse((await db('timeline_games').where({ id: dual.game.gameId }).first()).deck);
    const byDate = dualDeck.cards.sort((x: any, y: any) => x.date.localeCompare(y.date)).map((c: any) => c.key);
    const offByOne = [byDate[byDate.length - 1], ...byDate.slice(0, -1)];
    await Promise.all([
      send(resumed, 'draft', { id, round: dual.round, gameId: dualA.game.gameId, revision: 0, order: offByOne }),
      send(b, 'draft', { id, round: dual.round, gameId: dual.game.gameId, revision: 0, order: byDate }),
    ]);
    const dualRoom = JSON.parse((await db('timeline_rooms').where({ id }).first()).payload);
    dualRoom.deadline = Date.now() - 1;
    await db('timeline_rooms').where({ id }).update({ deadline: dualRoom.deadline, payload: JSON.stringify(dualRoom) });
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
  }, 45000);
});
