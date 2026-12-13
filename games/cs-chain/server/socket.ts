import type { Server } from 'socket.io';
import { z } from 'zod';
import { onPlayerListChanged } from '../../../server/src/services/playerCache';
import { NUMERIC_ROOM_CODE_PATTERN } from '../../../server/src/rooms/kernel/codes';
import { startLeasedWorker } from '../../../server/src/rooms/kernel/lease';
import { lookupOccupancy } from '../../../server/src/rooms/kernel/occupancy';
import { createWatchRoomSocket } from '../../../server/src/rooms/kernel/watchSocket';
import { HttpError } from '../../../server/src/middleware/common';
import { db } from '../../../server/src/db/knex';
import { logTransientError } from '../../../server/src/services/transientLog';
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
  const timers = new Map<string, { dueAt: number; timer: NodeJS.Timeout }>();

  function scheduleDeadline(id: string, dueAt: number | null) {
    const existing = timers.get(id);
    if (runtime.isClosing() || dueAt === null) {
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
      if (runtime.isClosing()) return;
      runtime.track(checkDeadline(id).catch((e) => logTransientError('[chain:deadline]', e)));
    }, Math.max(1, delay + 25));
    timer.unref();
    timers.set(id, { dueAt, timer });
  }

  let generation = -1;
  let eligibilityRunning: Promise<void> | null = null;
  let eligibilityRecheck = false;

  function checkEligibility(): Promise<void> {
    if (eligibilityRunning) {
      eligibilityRecheck = true;
      return eligibilityRunning;
    }
    const task = runtime.track(
      (async () => {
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
        } while (eligibilityRecheck && !runtime.isClosing());
      })()
        .catch((e) => logTransientError('[chain:eligibility]', e))
        .finally(() => {
          eligibilityRunning = null;
        }),
    );
    eligibilityRunning = task;
    return task;
  }

  const runtime = createWatchRoomSocket<Owner, Awaited<ReturnType<typeof view>>>(io, {
    game: 'cs-chain',
    eventPrefix: 'chain',
    pendingField: 'chainPending',
    channel,
    describe: describeRoom,
    cancelQueue,
    rateLimit: (name) => ({
      perIdentity: name === 'create' || name === 'join' ? 10 : 240,
      perIp: name === 'join' ? 30 : 720,
    }),
    isMember,
    onPresence: (c) => presence(c.roomId, c.identityKey, c.online),
    beforeWatch: (id) => checkDeadline(id),
    onWatchAttach: (id, me) => presence(id, me.key, true),
    onWatchDetach: (id, me) => presence(id, me.key, false),
    readView: async (id, me) => {
      const state = await view(id, me);
      if (state.phase === 'confirm' || state.phase === 'playing') {
        scheduleDeadline(id, state.until);
      }
      return state;
    },
    registerHandlers: ({ owner, getWatched, watch, unwatch, handle }) => {
      const id = z.object({ id: z.uuid() });
      handle('resume', z.object({}), async () => {
        const r = await lookupOccupancy(owner().key);
        return r?.game === 'cs-chain' && (await isMember(r.roomId, owner().key)) ? { id: r.roomId } : {};
      });
      handle('create', id, async (a) => watch(await createRoom(owner(), a.id)));
      handle('join', z.object({ code: z.string().regex(NUMERIC_ROOM_CODE_PATTERN) }), async (a) =>
        watch(await joinRoom(owner(), a.code)),
      );
      handle('state', id, (a) => watch(a.id));
      handle('unwatch', id, async (a) => {
        if (getWatched() === a.id) await unwatch();
        return {};
      });
      handle('action', actionSchema, async (a) => {
        const result = await act(owner(), a, getWatched() === a.id);
        if (!result) {
          await unwatch();
          return null;
        }
        if ('view' in result && result.view && getWatched() === a.id) {
          scheduleDeadline(a.id, result.view.until);
          return { ...result.view, feedback: result.feedback };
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
    },
    onStop: async () => {
      for (const { timer } of timers.values()) clearTimeout(timer);
      timers.clear();
      stopDeadlineHook();
      stopListUpdates();
      await Promise.all([stopSweep(), stopSolo(), stopEligibility()]);
    },
  });

  const stopDeadlineHook = onRoomDeadline(scheduleDeadline);
  const stopListUpdates = onPlayerListChanged(() => {
    io.emit('chain:roster-changed');
    if (!runtime.isClosing()) void checkEligibility();
  });
  const stopSweep = startLeasedWorker('chain-deadlines', 5_000, sweep);
  const stopSolo = startLeasedWorker('chain-solo-expiry', 30_000, expireSolo);
  const stopEligibility = startLeasedWorker('chain-eligibility', 15_000, checkEligibility);

  return runtime.stop;
}
