import type { Server } from 'socket.io';
import { z } from 'zod';
import { startLeasedWorker } from '../../../server/src/rooms/kernel/lease';
import { createWatchRoomSocket } from '../../../server/src/rooms/kernel/watchSocket';
import { logTransientError } from '../../../server/src/services/transientLog';
import { cardOrder, difficulty, handSize } from './rules';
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

const uid = z.string().uuid();
const channel = (id: string) => 'timeline:' + id;

export function setupTimelineSocket(io: Server) {
  const notify = (id: string) => {
    io.to(channel(id)).emit('timeline:changed', { id });
  };
  const timers = new Map<string, { round: string; timer: NodeJS.Timeout }>();

  async function readRoom(id: string, owner: Owner) {
    const view = await roomView(id, owner);
    const scheduled = timers.get(id);
    if (view.phase === 'playing' && !runtime.isClosing() && scheduled?.round !== view.round) {
      if (scheduled) clearTimeout(scheduled.timer);
      const timer = setTimeout(() => {
        timers.delete(id);
        runtime.track(
          checkRoomDeadline(id)
            .then(() => notify(id))
            .catch((e) => logTransientError('[timeline:deadline]', e)),
        );
      }, Math.max(1, view.deadline - Date.now() + 25));
      timer.unref();
      timers.set(id, { round: view.round, timer });
    } else if (scheduled && scheduled.round === view.round && view.phase !== 'playing') {
      clearTimeout(scheduled.timer);
      timers.delete(id);
    }
    return view;
  }

  const runtime = createWatchRoomSocket<Owner, Awaited<ReturnType<typeof roomView>>>(io, {
    game: 'timeline-sort',
    eventPrefix: 'timeline',
    pendingField: 'timelinePending',
    channel,
    rateLimit: (name) => {
      const draft = name === 'draft';
      return {
        perIdentity: name === 'create' ? 8 : draft ? 600 : 100,
        perIp: draft ? 1800 : 240,
      };
    },
    isMember: roomMember,
    onPresence: async (c) => {
      await presenceChanged(c.roomId, c.identityKey, c.online);
      notify(c.roomId);
    },
    onWatchAttach: (id, _owner, becameOnline) => {
      if (becameOnline) notify(id);
    },
    onWatchDetach: async (id, me) => {
      await presenceChanged(id, me.key, false);
      notify(id);
    },
    readView: readRoom,
    registerHandlers: ({ owner, getWatched, watch, unwatch, handle }) => {
      handle(
        'create',
        z.object({ id: uid, mode: difficulty, hand: handSize.default(5), bestOf: bestOf.default(1) }).strict(),
        async (a) => watch(await createRoom(owner(), a.mode, a.id, a.hand, a.bestOf)),
      );
      handle('join', z.object({ code: z.string().trim().length(5) }).strict(), async (a) => {
        const id = await joinRoom(owner(), a.code);
        return watch(id);
      });
      handle('state', z.object({ id: uid }).strict(), (a) =>
        getWatched() === a.id ? readRoom(a.id, owner()) : watch(a.id));
      handle(
        'draft',
        z
          .object({
            id: uid,
            round: uid,
            gameId: uid,
            revision: z.number().int().nonnegative(),
            order: cardOrder,
          })
          .strict(),
        (a) => saveDraft(owner(), a),
      );
      handle('unwatch', z.object({ id: uid }).strict(), async (a) => {
        if (getWatched() === a.id) await unwatch();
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
            order: cardOrder.optional(),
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
    },
    onStop: async () => {
      for (const { timer } of timers.values()) clearTimeout(timer);
      timers.clear();
      await Promise.all([stopRoomExpiry(), stopSoloExpiry(), stopClosedPurge()]);
    },
  });

  const stopRoomExpiry = startLeasedWorker('timeline-expiry', 5_000, () => expireRooms(notify));
  const stopSoloExpiry = startLeasedWorker('timeline-solo-expiry', 30_000, expireSoloGames);
  const stopClosedPurge = startLeasedWorker('timeline-closed-purge', 600_000, purgeClosedRooms, 60_000);

  return runtime.stop;
}
