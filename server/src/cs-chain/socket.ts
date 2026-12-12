import type { Server } from 'socket.io';
import { z } from 'zod';
import { onPlayerListChanged } from '../services/playerCache';
import { activateRoomAdapter } from '../rooms/kernel';
import { registerKernelEvent } from '../rooms/kernel/events';
import { startLeasedWorker } from '../rooms/kernel/lease';
import { lookupOccupancy } from '../rooms/kernel/occupancy';
import { attachPresence, detachPresence, watchScope } from '../rooms/kernel/presence';
import { assertSocketIdentity, consumePacketIdentityVerified } from '../socket/middleware';
import { HttpError } from '../middleware/common';
import { socketAllowedWithIp } from '../socket/connection';
import { db } from '../db/knex';
import { logTransientError } from '../services/transientLog';
import { listActiveChainGameIds, readActiveChainGame } from './activeStore';
import { expireSolo, gameState, type Owner } from './games';
import {
  act,
  actionSchema,
  cancelQueue,
  channel,
  createRoom,
  checkDeadline,
  describeRoom,
  isMember,
  joinRoom,
  notify,
  onRoomDeadline,
  presence,
  queue,
  sweep,
  view,
} from './rooms';

const MAX_LOCAL_DEADLINE_DELAY_MS = 310_000;
const MAX_LOCAL_DEADLINE_TIMERS = 4096;

export function setupChainSocket(io: Server) {
  const stopAdapter = activateRoomAdapter({
    game: 'cs-chain',
    presence: 'watch',
    describe: describeRoom,
    isActiveMember: async (id, key) => ((await isMember(id, key)) ? 'player' : false),
    onPresence: (c) => presence(c.roomId, c.identityKey, c.online),
    cancelQueue,
  });
  const pending = new Set<Promise<unknown>>();
  const timers = new Map<string, { dueAt: number; timer: NodeJS.Timeout }>();
  let closing = false;
  function scheduleDeadline(id: string, dueAt: number | null) {
    const existing = timers.get(id);
    if (closing || dueAt === null) {
      if (existing) {
        clearTimeout(existing.timer);
        timers.delete(id);
      }
      return;
    }
    const delay = dueAt - Date.now();
    if (delay > MAX_LOCAL_DEADLINE_DELAY_MS) {
      if (existing) {
        clearTimeout(existing.timer);
        timers.delete(id);
      }
      return;
    }
    if (existing && existing.dueAt === dueAt) return;
    if (existing) clearTimeout(existing.timer);
    if (!existing && timers.size >= MAX_LOCAL_DEADLINE_TIMERS) return;
    const timer = setTimeout(() => {
      timers.delete(id);
      if (closing) return;
      const task = checkDeadline(id).catch((e) => logTransientError('[chain:deadline]', e));
      pending.add(task);
      void task.finally(() => pending.delete(task));
    }, Math.max(1, delay + 25));
    timer.unref();
    timers.set(id, { dueAt, timer });
  }
  const stopDeadlineHook = onRoomDeadline(scheduleDeadline);

  let generation = -1;
  let eligibilityRunning: Promise<void> | null = null;
  let eligibilityRecheck = false;
  function checkEligibility(): Promise<void> {
    if (eligibilityRunning) {
      eligibilityRecheck = true;
      return eligibilityRunning;
    }
    const task = (async () => {
      do {
        eligibilityRecheck = false;
        const row = await db('chain_eligibility').sum({ n: 'generation' }).first();
        const value = Number(row?.n ?? 0);
        if (generation !== value) {
          const seen = new Set<string>();
          for (const id of await listActiveChainGameIds()) {
            seen.add(id);
            const active = await readActiveChainGame(id);
            if (!active) continue;
            try {
              await gameState(db, id, null);
            } catch (e) {
              if (!(e instanceof HttpError && e.code === 'GAME_NOT_FOUND')) throw e;
            }
            if (active.roomId) notify(active.roomId);
          }
          for (const r of await db('chain_games').where({ finished: false }).select('id', 'room_id')) {
            if (seen.has(r.id)) continue;
            try {
              await gameState(db, r.id, null);
            } catch (e) {
              if (!(e instanceof HttpError && e.code === 'GAME_NOT_FOUND')) throw e;
            }
            if (r.room_id) notify(r.room_id);
          }
          io.emit('chain:roster-changed');
          generation = value;
        }
      } while (eligibilityRecheck && !closing);
    })()
      .catch((e) => logTransientError('[chain:eligibility]', e))
      .finally(() => {
        eligibilityRunning = null;
        pending.delete(task);
      });
    eligibilityRunning = task;
    pending.add(task);
    return task;
  }

  const stopListUpdates = onPlayerListChanged(() => {
    io.emit('chain:roster-changed');
    if (!closing) void checkEligibility();
  });
  const stopSweep = startLeasedWorker('chain-deadlines', 5_000, sweep);
  const stopSolo = startLeasedWorker('chain-solo-expiry', 30_000, expireSolo);
  const stopEligibility = startLeasedWorker('chain-eligibility', 15_000, checkEligibility);
  io.on('connection', (socket) => {
    const owner = () => socket.data.identity as Owner;
    let watched: string | null = null,
      ordered: Promise<unknown> = Promise.resolve();
    async function unwatch() {
      const id = watched;
      if (!id) return;
      watched = null;
      await socket.leave(channel(id));
      if (await detachPresence(socket.id, watchScope('cs-chain', id))) await presence(id, owner().key, false);
    }
    async function watch(id: string) {
      if (watched !== id) await checkDeadline(id);
      if (!(await isMember(id, owner().key))) throw new HttpError(404, 'GAME_NOT_FOUND');
      if (watched !== id) {
        await unwatch();
        await socket.join(channel(id));
        watched = id;
        await attachPresence(socket.id, owner().key, watchScope('cs-chain', id));
        await presence(id, owner().key, true);
      }
      const state = await view(id, owner());
      if (state.phase === 'confirm' || state.phase === 'playing') {
        scheduleDeadline(id, state.until);
      }
      return state;
    }
    function handle<T>(name: string, schema: z.ZodType<T>, run: (data: T) => Promise<unknown>) {
      const event = 'chain:' + name;
      registerKernelEvent<T>(socket, {
        event,
        schema,
        ack: 'envelope',
        order: 'pending-then-validate',
        pendingField: 'chainPending',
        before: async () => {
          const o = owner();
          if (!o) throw new HttpError(401, 'IDENTITY_REQUIRED');
          const verified = consumePacketIdentityVerified(socket, o);
          const perId = name === 'create' || name === 'join' ? 10 : 240;
          const perIp = name === 'join' ? 30 : 720;
          if (!(await socketAllowedWithIp(socket, event, o.key, perId, perIp, 60)))
            throw new HttpError(429, 'RATE_LIMITED');
          if (!verified) await assertSocketIdentity(socket, o);
        },
        handler: (data) => {
          const next = ordered.then(() => run(data));
          ordered = next.catch(() => {});
          return next;
        },
        track: (p) => {
          pending.add(p);
          void p.finally(() => pending.delete(p));
        },
        mapError: (e) => ({
          ok: false,
          code:
            e instanceof HttpError
              ? e.code
              : (e as { code?: string }).code === 'VALIDATION_FAILED'
                ? 'VALIDATION_FAILED'
                : 'INTERNAL_ERROR',
          ...(e instanceof HttpError ? e.details : {}),
        }),
      });
    }
    const id = z.object({ id: z.uuid() });
    handle('resume', z.object({}), async () => {
      const r = await lookupOccupancy(owner().key);
      return r?.game === 'cs-chain' && (await isMember(r.roomId, owner().key)) ? { id: r.roomId } : {};
    });
    handle('create', id, async (a) => watch(await createRoom(owner(), a.id)));
    handle('join', z.object({ code: z.string().regex(/^\d{5}$/) }), async (a) =>
      watch(await joinRoom(owner(), a.code)),
    );
    handle('state', id, (a) => watch(a.id));
    handle('unwatch', id, async (a) => {
      if (watched === a.id) await unwatch();
      return {};
    });
    handle('action', actionSchema, async (a) => {
      const result = await act(owner(), a);
      if (!result) {
        await unwatch();
        return null;
      }
      return { ...(await watch(a.id)), feedback: 'feedback' in result ? result.feedback : null };
    });
    handle('queue', z.object({ ticket: z.uuid(), renew: z.boolean() }), async (a) =>
      queue(owner(), a.ticket, a.renew),
    );
    handle('cancel', z.object({ ticket: z.uuid() }), async (a) => {
      await cancelQueue(owner().key, a.ticket);
      return {};
    });
  });
  return async () => {
    closing = true;
    for (const { timer } of timers.values()) clearTimeout(timer);
    timers.clear();
    stopDeadlineHook();
    stopListUpdates();
    stopAdapter();
    await Promise.all([stopSweep(), stopSolo(), stopEligibility()]);
    await Promise.allSettled([...pending]);
  };
}
