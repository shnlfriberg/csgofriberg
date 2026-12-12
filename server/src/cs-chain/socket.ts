import type { Server } from 'socket.io';
import { z } from 'zod';
import { onPlayerListChanged } from '../services/playerCache';
import { activateRoomAdapter } from '../rooms/kernel';
import { registerKernelEvent } from '../rooms/kernel/events';
import { startLeasedWorker } from '../rooms/kernel/lease';
import { lookupOccupancy } from '../rooms/kernel/occupancy';
import { attachPresence, detachPresence, watchScope } from '../rooms/kernel/presence';
import { authenticateCookie, getGuestFromCookie } from '../middleware/auth';
import { isGuestBanned } from '../services/guestAccounts';
import { HttpError } from '../middleware/common';
import { socketAllowedWithIp } from '../socket/connection';
import { db } from '../db/knex';
import { transaction } from '../card-link/transaction';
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
  presence,
  queue,
  sweep,
  view,
} from './rooms';

export function setupChainSocket(io: Server) {
  const stopAdapter = activateRoomAdapter({
    game: 'cs-chain',
    presence: 'watch',
    describe: describeRoom,
    isActiveMember: async (id, key) => ((await isMember(id, key)) ? 'player' : false),
    onPresence: (c) => presence(c.roomId, c.identityKey, c.online),
    cancelQueue,
  });
  const stopListUpdates = onPlayerListChanged(() => io.emit('chain:roster-changed'));
  let generation = -1;
  const stopWorker = startLeasedWorker('chain-deadlines', 750, async () => {
    await sweep();
    await expireSolo();
    const row = await db('chain_eligibility').sum({ n: 'generation' }).first();
    const value = Number(row?.n ?? 0);
    if (generation !== value) {
      for (const r of await db('chain_games').where({ finished: false }).select('id', 'room_id')) {
        await transaction((k) => gameState(k, r.id, null));
        if (r.room_id) notify(r.room_id);
      }
      io.emit('chain:roster-changed');
      generation = value;
    }
  });
  const pending = new Set<Promise<unknown>>();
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
      return view(id, owner());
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
          const perId = name === 'create' || name === 'join' ? 10 : 240;
          const perIp = name === 'join' ? 30 : 720;
          if (!(await socketAllowedWithIp(socket, event, o.key, perId, perIp, 60)))
            throw new HttpError(429, 'RATE_LIMITED');
          if (o.userId) {
            if ((await authenticateCookie(socket.handshake.headers.cookie))?.id !== o.userId)
              throw new HttpError(401, 'AUTH_EXPIRED');
          } else if (
            getGuestFromCookie(socket.handshake.headers.cookie)?.key !== o.key.slice(2) ||
            (await isGuestBanned(o.key.slice(2)))
          )
            throw new HttpError(403, 'USER_BANNED');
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
    stopListUpdates();
    stopAdapter();
    await stopWorker();
    await Promise.allSettled([...pending]);
  };
}
