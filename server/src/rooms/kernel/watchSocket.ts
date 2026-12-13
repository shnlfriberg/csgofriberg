import type { Server, Socket } from 'socket.io';
import type { z } from 'zod';
import { HttpError } from '../../middleware/common';
import { socketAllowedWithIp } from '../../socket/connection';
import { assertSocketIdentity, consumePacketIdentityVerified } from '../../socket/middleware';
import { activateRoomAdapter } from './index';
import { registerKernelEvent } from './events';
import { attachPresence, detachPresence, watchScope } from './presence';
import type { GameId } from './protocol';
import type { GameRoomAdapter, PresenceChange } from './registry';

export interface WatchRoomOwner {
  key: string;
  userId?: number | null;
}

export interface WatchRoomRateLimit {
  perIdentity: number;
  perIp: number;
  windowSeconds?: number;
}

export interface WatchRoomConnectionContext<TOwner extends WatchRoomOwner, TView> {
  socket: Socket;
  owner: () => TOwner;
  getWatched: () => string | null;
  watch: (id: string) => Promise<TView>;
  unwatch: () => Promise<void>;
  handle: <T>(name: string, schema: z.ZodType<T>, handler: (body: T) => Promise<unknown>) => void;
}

export interface WatchRoomSocketSpec<TOwner extends WatchRoomOwner, TView> {
  game: GameId;
  eventPrefix: string;
  pendingField: string;
  channel: (roomId: string) => string;
  rateLimit: (eventName: string) => WatchRoomRateLimit;
  isMember: (roomId: string, identityKey: string) => Promise<boolean>;
  describe?: GameRoomAdapter['describe'];
  cancelQueue?: GameRoomAdapter['cancelQueue'];
  onPresence: (change: PresenceChange) => Promise<void>;
  beforeWatch?: (roomId: string, owner: TOwner) => Promise<void>;
  onWatchAttach?: (roomId: string, owner: TOwner, becameOnline: boolean) => Promise<void> | void;
  onWatchDetach?: (roomId: string, owner: TOwner) => Promise<void> | void;
  readView: (roomId: string, owner: TOwner) => Promise<TView>;
  registerHandlers: (ctx: WatchRoomConnectionContext<TOwner, TView>) => void;
  onStop?: () => Promise<void> | void;
  mapError?: (err: unknown) => Record<string, unknown>;
}

export interface WatchRoomSocketRuntime {
  track: <T>(task: Promise<T>) => Promise<T>;
  isClosing: () => boolean;
  stop: () => Promise<void>;
}

export function mapWatchSocketError(err: unknown): Record<string, unknown> {
  if (err instanceof HttpError) {
    return { ok: false, code: err.code, ...err.details };
  }
  if ((err as { code?: string } | null)?.code === 'VALIDATION_FAILED') {
    return { ok: false, code: 'VALIDATION_FAILED' };
  }
  if (err instanceof Error && err.message === 'REDIS_UNAVAILABLE') {
    return { ok: false, code: 'REDIS_UNAVAILABLE' };
  }
  console.error('[watch-socket]', err);
  return { ok: false, code: 'INTERNAL_ERROR' };
}

export function createWatchRoomSocket<TOwner extends WatchRoomOwner, TView>(
  io: Server,
  spec: WatchRoomSocketSpec<TOwner, TView>,
): WatchRoomSocketRuntime {
  const stopAdapter = activateRoomAdapter({
    game: spec.game,
    presence: 'watch',
    ...(spec.describe ? { describe: spec.describe } : {}),
    isActiveMember: async (id, key) => ((await spec.isMember(id, key)) ? 'player' : false),
    onPresence: spec.onPresence,
    ...(spec.cancelQueue ? { cancelQueue: spec.cancelQueue } : {}),
  });

  const pending = new Set<Promise<unknown>>();
  let closing = false;
  const mapError = spec.mapError ?? mapWatchSocketError;

  function track<T>(task: Promise<T>): Promise<T> {
    pending.add(task);
    void task.then(
      () => {
        pending.delete(task);
      },
      () => {
        pending.delete(task);
      },
    );
    return task;
  }

  function onConnection(socket: Socket): void {
    const owner = () => socket.data.identity as TOwner;
    let watched: string | null = null;
    // Serialize this socket's watches and commands to prevent a late unwatch from detaching a new subscription.
    let ordered: Promise<unknown> = Promise.resolve();

    const unwatch = async (): Promise<void> => {
      const id = watched;
      if (!id) return;
      watched = null;
      await socket.leave(spec.channel(id));
      const change = await detachPresence(socket.id, watchScope(spec.game, id));
      if (change) {
        await spec.onWatchDetach?.(id, owner());
      }
    };

    const watch = async (id: string): Promise<TView> => {
      const me = owner();
      if (watched !== id) {
        await spec.beforeWatch?.(id, me);
      }
      if (!(await spec.isMember(id, me.key))) {
        throw new HttpError(404, 'GAME_NOT_FOUND');
      }
      if (watched !== id) {
        if (watched) await unwatch();
        await socket.join(spec.channel(id));
        watched = id;
        const becameOnline = await attachPresence(socket.id, me.key, watchScope(spec.game, id));
        await spec.onWatchAttach?.(id, me, becameOnline);
      }
      return spec.readView(id, me);
    };

    function handle<T>(
      name: string,
      schema: z.ZodType<T>,
      handler: (body: T) => Promise<unknown>,
    ): void {
      const event = `${spec.eventPrefix}:${name}`;
      registerKernelEvent<T>(socket, {
        event,
        schema,
        ack: 'envelope',
        order: 'pending-then-validate',
        pendingField: spec.pendingField,
        before: async () => {
          const me = owner();
          if (!me) throw new HttpError(401, 'IDENTITY_REQUIRED');
          const verified = consumePacketIdentityVerified(socket, me);
          const limit = spec.rateLimit(name);
          if (
            !(await socketAllowedWithIp(
              socket,
              event,
              me.key,
              limit.perIdentity,
              limit.perIp,
              limit.windowSeconds ?? 60,
            ))
          ) {
            throw new HttpError(429, 'RATE_LIMITED');
          }
          if (!verified) await assertSocketIdentity(socket, me);
        },
        handler: (payload) => {
          const next = ordered.then(() => handler(payload));
          ordered = next.catch(() => {});
          return next;
        },
        track: (p) => {
          track(p);
        },
        mapError: (err) => mapError(err),
      });
    }

    spec.registerHandlers({
      socket,
      owner,
      getWatched: () => watched,
      watch,
      unwatch,
      handle,
    });
  }

  io.on('connection', onConnection);

  async function stop(): Promise<void> {
    closing = true;
    io.off('connection', onConnection);
    stopAdapter();
    await spec.onStop?.();
    await Promise.allSettled([...pending]);
  }

  return {
    track,
    isClosing: () => closing,
    stop,
  };
}
