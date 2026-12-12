import type { Server } from 'socket.io';
import { z } from 'zod';
import { activateRoomAdapter } from '../rooms/kernel';
import { registerKernelEvent } from '../rooms/kernel/events';
import { startLeasedWorker } from '../rooms/kernel/lease';
import { attachPresence, detachPresence, watchScope } from '../rooms/kernel/presence';
import { assertSocketIdentity, consumePacketIdentityVerified } from '../socket/middleware';
import { socketAllowedWithIp } from '../socket/connection';
import { HttpError } from '../middleware/common';
import { difficulty, handSize } from './rules';
import { bestOf } from './series';
import { expireSoloGames, type Owner } from './games';
import {
  actRoom,
  checkRoomDeadline,
  createRoom,
  expireRooms,
  joinRoom,
  presenceChanged,
  purgeClosedRooms,
  roomMember,
  roomView,
  saveDraft,
} from './rooms';
import { logTransientError } from '../services/transientLog';

const uid = z.string().uuid();
const channel = (id: string) => 'timeline:' + id;
export function setupTimelineSocket(io: Server) {
  const notify = (id: string) => {
    io.to(channel(id)).emit('timeline:changed', { id });
  };
  const unregister = activateRoomAdapter({
    game: 'timeline-sort',
    presence: 'watch',
    isActiveMember: async (id, key) => ((await roomMember(id, key)) ? 'player' : false),
    onPresence: async (c) => {
      await presenceChanged(c.roomId, c.identityKey, c.online);
      notify(c.roomId);
    },
  });
  const stopRoomExpiry = startLeasedWorker('timeline-expiry', 5_000, () => expireRooms(notify));
  const stopSoloExpiry = startLeasedWorker('timeline-solo-expiry', 30_000, expireSoloGames);
  const stopClosedPurge = startLeasedWorker('timeline-closed-purge', 600_000, purgeClosedRooms, 60_000);
  const pending = new Set<Promise<unknown>>();
  const timers = new Map<string, { round: string; timer: NodeJS.Timeout }>();
  let closing = false;
  async function readRoom(id: string, owner: Owner) {
    const view = await roomView(id, owner);
    const scheduled = timers.get(id);
    if (view.phase === 'playing' && !closing && scheduled?.round !== view.round) {
      if (scheduled) clearTimeout(scheduled.timer);
      const timer = setTimeout(() => {
        timers.delete(id);
        const task = checkRoomDeadline(id).then(() => notify(id)).catch((e) => logTransientError('[timeline:deadline]', e));
        pending.add(task);
        void task.finally(() => pending.delete(task));
      }, Math.max(1, view.deadline - Date.now() + 25));
      timer.unref();
      timers.set(id, { round: view.round, timer });
    } else if (scheduled && scheduled.round === view.round && view.phase !== 'playing') {
      clearTimeout(scheduled.timer);
      timers.delete(id);
    }
    return view;
  }
  io.on('connection', (socket) => {
    const owner = () => socket.data.identity as Owner;
    let watched: string | null = null;
    // Serialize this socket's watches and commands to prevent a late unwatch from detaching a new subscription.
    let ordered: Promise<unknown> = Promise.resolve();
    const watch = async (id: string) => {
      if (!(await roomMember(id, owner().key))) throw new HttpError(404, 'GAME_NOT_FOUND');
      if (watched !== id) {
        if (watched) await unwatch();
        await socket.join(channel(id));
        watched = id;
        if (await attachPresence(socket.id, owner().key, watchScope('timeline-sort', id))) notify(id);
      }
      return readRoom(id, owner());
    };
    const unwatch = async () => {
      if (!watched) return;
      const id = watched;
      watched = null;
      await socket.leave(channel(id));
      const change = await detachPresence(socket.id, watchScope('timeline-sort', id));
      if (change) {
        await presenceChanged(id, owner().key, false);
        notify(id);
      }
    };
    function handle<T>(name: string, schema: z.ZodType<T>, handler: (body: T) => Promise<unknown>) {
      const event = 'timeline:' + name;
      registerKernelEvent<T>(socket, {
        event,
        schema,
        handler: (payload) => {
          const next = ordered.then(() => handler(payload));
          ordered = next.catch(() => {});
          return next;
        },
        ack: 'envelope',
        order: 'pending-then-validate',
        pendingField: 'timelinePending',
        track: (p) => {
          pending.add(p);
          void p.finally(() => pending.delete(p));
        },
        before: async () => {
          const me = owner();
          if (!me) throw new HttpError(401, 'IDENTITY_REQUIRED');
          const verified = consumePacketIdentityVerified(socket, me);
          const draft = name === 'draft';
          if (!(await socketAllowedWithIp(socket, event, me.key, name === 'create' ? 8 : draft ? 600 : 100, draft ? 1800 : 240, 60)))
            throw new HttpError(429, 'RATE_LIMITED');
          if (!verified) await assertSocketIdentity(socket, me);
        },
        mapError: (e) => ({
          ok: false,
          code:
            e instanceof HttpError
              ? e.code
              : (e as { code?: string })?.code === 'VALIDATION_FAILED'
                ? 'VALIDATION_FAILED'
                : 'INTERNAL_ERROR',
          ...(e instanceof HttpError ? e.details : {}),
        }),
      });
    }
    handle('create', z.object({ id: uid, mode: difficulty, hand: handSize.default(5), bestOf: bestOf.default(1) }).strict(), async (a) =>
      watch(await createRoom(owner(), a.mode, a.id, a.hand, a.bestOf)),
    );
    handle('join', z.object({ code: z.string().trim().length(5) }).strict(), async (a) => {
      const id = await joinRoom(owner(), a.code);
      const v = await watch(id);
      notify(id);
      return v;
    });
    handle('state', z.object({ id: uid }).strict(), (a) => watch(a.id));
    handle('draft', z.object({ id: uid, round: uid, gameId: uid, revision: z.number().int().nonnegative(),
      order: z.array(uid).min(5).max(7) }).strict(), (a) => saveDraft(owner(), a));
    handle('unwatch', z.object({ id: uid }).strict(), async (a) => {
      if (watched === a.id) await unwatch();
      return {};
    });
    handle(
      'action',
      z
        .object({
          id: uid,
          round: uid,
          action: z.enum(['ready', 'start', 'leave', 'submit', 'vote']),
          wanted: z.boolean().optional(),
          gameId: uid.optional(),
          order: z.array(uid).min(5).max(7).optional(),
          requestId: uid.optional(),
        })
        .strict(),
      async (a) => {
        await actRoom(owner(), a);
        notify(a.id);
        if (a.action === 'leave') {
          await unwatch();
          return null;
        }
        return readRoom(a.id, owner());
      },
    );
  });
  return async () => {
    closing = true;
    for (const { timer } of timers.values()) clearTimeout(timer);
    timers.clear();
    unregister();
    await Promise.all([stopRoomExpiry(), stopSoloExpiry(), stopClosedPurge()]);
    await Promise.allSettled([...pending]);
  };
}
