import { authenticateCookie } from '../../middleware/auth';
import { getPresenceStats } from '../../services/presence';
import { dailySignal, setDailyPresence } from '../../services/dailyPresence';
import { logTransientError } from '../../services/transientLog';
import { socketAllowedWithIp } from '../connection';
import { registerSocketEvent, SocketAck } from '../event';
import { PRESENCE_SUBSCRIBERS_ROOM } from '../workers';
import { SocketEventContext } from './context';

type PresenceEventContext = SocketEventContext & {
  presenceSubscribers: Set<string>;
};

export async function handlePresenceSubscribe(
  context: PresenceEventContext,
  _payload: unknown,
  ack?: SocketAck
): Promise<void> {
  const { socket, me, presenceSubscribers } = context;
  if (!(await socketAllowedWithIp(socket, 'presence-subscribe', me.key, 10, 60, 10))) {
    ack?.({ code: 'RATE_LIMITED' });
    return;
  }
  const user = await authenticateCookie(socket.handshake.headers.cookie);
  if (!user || user.role !== 'admin') {
    ack?.({ code: 'FORBIDDEN' });
    return;
  }
  if (!socket.connected) return;
  presenceSubscribers.add(socket.id);
  await socket.join(PRESENCE_SUBSCRIBERS_ROOM);
  const stats = await getPresenceStats();
  if (!socket.connected) {
    presenceSubscribers.delete(socket.id);
    return;
  }
  socket.emit('presence:stats', stats);
  ack?.({ ok: true, stats });
}

export async function handlePresenceUnsubscribe(
  context: PresenceEventContext,
  _payload: unknown,
  ack?: SocketAck
): Promise<void> {
  context.presenceSubscribers.delete(context.socket.id);
  await context.socket.leave(PRESENCE_SUBSCRIBERS_ROOM);
  ack?.({ ok: true });
}

export function registerPresenceEvents(context: PresenceEventContext): void {
  const { socket, me } = context;
  let watching = false;
  registerSocketEvent(
    socket, 'presence:daily',
    async (signal, ack) => {
      if (!socket.connected) return;
      if (!(await socketAllowedWithIp(socket, 'presence-daily', me.key, 20, 120, 10))) {
        ack?.({ code: 'RATE_LIMITED' });
        return;
      }
      watching = signal !== null;
      await setDailyPresence(socket.id, me.key, signal);
      ack?.({ ok: true });
    },
    dailySignal,
  );
  socket.once('disconnect', () => {
    if (watching) void setDailyPresence(socket.id, me.key, null)
      .catch(err => logTransientError('[presence:daily:disconnect]', err));
  });
  registerSocketEvent(
    context.socket,
    'presence:subscribe',
    (payload, ack) => handlePresenceSubscribe(context, payload, ack)
  );
  registerSocketEvent(
    context.socket,
    'presence:unsubscribe',
    (payload, ack) => handlePresenceUnsubscribe(context, payload, ack)
  );
}
