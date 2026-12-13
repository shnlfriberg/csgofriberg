import { Server, Socket } from 'socket.io';
import { config } from '../config';
import { db } from '../db/knex';
import {
  authenticateCookie,
  getGuestFromCookie,
  hasAuthSessionCookie,
  userNameFromUsername,
} from '../middleware/auth';
import { HttpError } from '../middleware/common';
import { consumeRateLimit } from '../middleware/rateLimit';
import { isGuestBanned, recordGuestSeen } from '../services/guestAccounts';
import { StoredIdentity } from '../services/roomStore';
import { acquireConnectionSlot, resolveSocketIp } from './connection';

const PACKET_IDENTITY_GRACE_MS = 250;
const AUDIT_INTERVAL_MS = 60_000;
const AUDIT_USER_CHUNK_SIZE = 500;
const AUDIT_GUEST_BATCH_SIZE = 50;
const MAX_TIMEOUT_MS = 2_147_483_647;

type SocketIdentityLike = {
  key: string;
  userId?: number | null;
};

interface PacketIdentityVerification {
  key: string;
  userId: number | null;
  at: number;
}

const trackedSockets = new Set<Socket>();
let auditTimer: NodeJS.Timeout | null = null;
let auditing = false;

export function markPacketIdentityVerified(
  socket: Socket,
  identity: SocketIdentityLike,
): PacketIdentityVerification {
  const token: PacketIdentityVerification = {
    key: identity.key,
    userId: identity.userId ?? null,
    at: Date.now(),
  };
  socket.data.packetIdentityVerified = token;
  return token;
}

export function clearPacketIdentityVerified(socket: Socket): void {
  socket.data.packetIdentityVerified = undefined;
}

export function consumePacketIdentityVerified(
  socket: Socket,
  identity: SocketIdentityLike,
  now = Date.now(),
): boolean {
  const verified = socket.data.packetIdentityVerified as PacketIdentityVerification | undefined;
  socket.data.packetIdentityVerified = undefined;
  if (!verified) return false;
  return (
    verified.key === identity.key &&
    verified.userId === (identity.userId ?? null) &&
    now - verified.at >= 0 &&
    now - verified.at <= PACKET_IDENTITY_GRACE_MS
  );
}

export async function assertSocketIdentity(
  socket: Socket,
  me: SocketIdentityLike,
): Promise<void> {
  if (me.userId) {
    if ((await authenticateCookie(socket.handshake.headers.cookie))?.id !== me.userId) {
      throw new HttpError(401, 'AUTH_EXPIRED');
    }
  } else if (
    getGuestFromCookie(socket.handshake.headers.cookie)?.key !== me.key.slice(2) ||
    (await isGuestBanned(me.key.slice(2)))
  ) {
    throw new HttpError(403, 'USER_BANNED');
  }
}

async function currentIdentity(socket: Socket): Promise<string | null> {
  const me = socket.data.identity as StoredIdentity;
  if (me.userId) {
    const user = await authenticateCookie(socket.handshake.headers.cookie);
    if (user?.id !== me.userId) return 'AUTH_EXPIRED';
    me.emailVerified = Boolean(user.email && user.emailVerified);
    return null;
  }
  return getGuestFromCookie(socket.handshake.headers.cookie)?.key === me.key.slice(2) &&
    !(await isGuestBanned(me.key.slice(2))) ? null : 'USER_BANNED';
}

function stopAuditSweeperIfIdle(): void {
  if (trackedSockets.size === 0 && auditTimer) {
    clearInterval(auditTimer);
    auditTimer = null;
  }
}

function startAuditSweeper(): void {
  if (auditTimer || trackedSockets.size === 0) return;
  auditTimer = setInterval(() => {
    void sweepTrackedSockets();
  }, AUDIT_INTERVAL_MS);
  auditTimer.unref();
}

export async function sweepTrackedSockets(): Promise<void> {
  if (auditing || trackedSockets.size === 0) return;
  auditing = true;
  try {
    const now = Date.now();
    const socketsByUserId = new Map<number, Array<{ socket: Socket; tokenVersion: number }>>();
    const guestSocketsByKey = new Map<string, Socket[]>();

    for (const socket of [...trackedSockets]) {
      if (!socket.connected) {
        trackedSockets.delete(socket);
        continue;
      }
      const me = socket.data.identity as StoredIdentity | undefined;
      if (!me) {
        socket.disconnect(true);
        continue;
      }
      if (me.userId) {
        const expiresAt = Number(socket.data.authExpiresAt);
        if (expiresAt > 0 && expiresAt <= now) {
          socket.disconnect(true);
          continue;
        }
        const tokenVersion = socket.data.authTokenVersion;
        if (typeof tokenVersion !== 'number') {
          const code = await currentIdentity(socket).catch(() => 'AUTH_EXPIRED');
          if (code && socket.connected) socket.disconnect(true);
          continue;
        }
        const list = socketsByUserId.get(me.userId);
        if (list) list.push({ socket, tokenVersion });
        else socketsByUserId.set(me.userId, [{ socket, tokenVersion }]);
      } else {
        const guestKey = me.key.slice(2);
        if (getGuestFromCookie(socket.handshake.headers.cookie)?.key !== guestKey) {
          socket.disconnect(true);
          continue;
        }
        const list = guestSocketsByKey.get(guestKey);
        if (list) list.push(socket);
        else guestSocketsByKey.set(guestKey, [socket]);
      }
    }

    if (socketsByUserId.size > 0) {
      const uniqueUserIds = [...socketsByUserId.keys()];
      for (let i = 0; i < uniqueUserIds.length; i += AUDIT_USER_CHUNK_SIZE) {
        const chunk = uniqueUserIds.slice(i, i + AUDIT_USER_CHUNK_SIZE);
        try {
          const rows = await db('users')
            .whereIn('id', chunk)
            .select('id', 'token_version', 'banned_at');
          const byId = new Map<number, { token_version: number; banned_at: unknown }>();
          for (const row of rows) {
            byId.set(Number(row.id), row);
          }
          for (const userId of chunk) {
            const row = byId.get(userId);
            for (const { socket, tokenVersion } of socketsByUserId.get(userId)!) {
              if (!socket.connected) continue;
              if (!row || row.banned_at || Number(row.token_version) !== tokenVersion) {
                socket.disconnect(true);
              }
            }
          }
        } catch {
          for (const userId of chunk) {
            for (const { socket } of socketsByUserId.get(userId)!) {
              if (socket.connected) socket.disconnect(true);
            }
          }
        }
      }
    }

    if (guestSocketsByKey.size > 0) {
      const entries = [...guestSocketsByKey.entries()];
      for (let i = 0; i < entries.length; i += AUDIT_GUEST_BATCH_SIZE) {
        const batch = entries.slice(i, i + AUDIT_GUEST_BATCH_SIZE);
        const results = await Promise.all(
          batch.map(async ([guestKey, sockets]) => {
            try {
              const banned = await isGuestBanned(guestKey);
              return { sockets, disconnect: banned };
            } catch {
              return { sockets, disconnect: true };
            }
          }),
        );
        for (const { sockets, disconnect } of results) {
          if (!disconnect) continue;
          for (const socket of sockets) {
            if (socket.connected) socket.disconnect(true);
          }
        }
      }
    }
  } finally {
    auditing = false;
    stopAuditSweeperIfIdle();
  }
}

export function registerSocketMiddleware(io: Server): void {
  io.use(async (socket, next) => {
    try {
      const user = await authenticateCookie(socket.handshake.headers.cookie);
      const guest = getGuestFromCookie(socket.handshake.headers.cookie);
      if (
        !user &&
        (hasAuthSessionCookie(socket.handshake.headers.cookie) ||
          socket.handshake.auth?.authenticated === true)
      ) {
        next(new Error('AUTH_EXPIRED'));
        return;
      }
      let identity: StoredIdentity | null = null;
      if (user) {
        identity = {
          key: `u:${user.id}`,
          userId: user.id,
          name: userNameFromUsername(user.username),
          emailVerified: Boolean(user.email && user.emailVerified),
        };
      } else if (guest) {
        if (await isGuestBanned(guest.key)) {
          next(new Error('USER_BANNED'));
          return;
        }
        void recordGuestSeen(guest.key, guest.name).catch(() => undefined);
        identity = {
          key: `g:${guest.key}`,
          userId: null,
          name: guest.name,
        };
      }
      if (!identity) {
        next(new Error('IDENTITY_REQUIRED'));
        return;
      }
      const ip = resolveSocketIp(
        socket.handshake.address,
        socket.handshake.headers['x-forwarded-for'],
        socket.handshake.headers['x-real-ip'],
        config.trustProxy
      );
      if (!(await consumeRateLimit('socket:connect', `${ip}:${identity.key}`, 30, 60))) {
        next(new Error('RATE_LIMITED'));
        return;
      }
      if (!(await acquireConnectionSlot(ip, identity.key, socket.id))) {
        next(new Error('TOO_MANY_CONNECTIONS'));
        return;
      }
      socket.data.identity = identity;
      socket.data.ip = ip;
      socket.data.connectionSlot = true;
      socket.data.authExpiresAt = user?.sessionExpiresAt;
      socket.data.authTokenVersion = user?.tokenVersion;
      next();
    } catch (err) {
      console.error('[socket:connect]', err);
      next(new Error(err instanceof Error && err.message === 'REDIS_UNAVAILABLE'
        ? 'REDIS_UNAVAILABLE'
        : 'INTERNAL_ERROR'));
    }
  });
  io.on('connection', (socket) => {
    let checking = 0;
    let count = 0;
    let until = Date.now() + 10_000;
    let ordered = Promise.resolve();
    socket.use((packet, next) => {
      if (until <= Date.now()) { count = 0; until = Date.now() + 10_000; }
      const ack = typeof packet.at(-1) === 'function' ? packet.at(-1) as (value: unknown) => void : null;
      const reject = (code: string) => ack?.({ ok: false, code });
      if (++count > 200 || checking >= 8) { reject('RATE_LIMITED'); return; }
      checking++;
      ordered = ordered.then(() => currentIdentity(socket)).then(code => {
        if (code) {
          clearPacketIdentityVerified(socket);
          reject(code);
          socket.disconnect(true);
        } else if (socket.connected) {
          const token = markPacketIdentityVerified(socket, socket.data.identity as StoredIdentity);
          next();
          process.nextTick(() => {
            if (socket.data.packetIdentityVerified === token) {
              socket.data.packetIdentityVerified = undefined;
            }
          });
        }
      }).catch(() => {
        clearPacketIdentityVerified(socket);
        reject('REDIS_UNAVAILABLE');
      }).finally(() => { checking--; });
    });
    // Revoke passive subscriptions too; packets alone would leave an idle,
    // expired connection receiving private pushes indefinitely.
    const deadline = Number(socket.data.authExpiresAt);
    const remaining = deadline - Date.now();
    const expiry = deadline > 0 && remaining <= MAX_TIMEOUT_MS
      ? setTimeout(() => socket.disconnect(true), Math.max(1, remaining))
      : null;
    expiry?.unref();
    if (socket.connected) {
      trackedSockets.add(socket);
      startAuditSweeper();
    }
    socket.once('disconnect', () => {
      trackedSockets.delete(socket);
      stopAuditSweeperIfIdle();
      clearPacketIdentityVerified(socket);
      if (expiry) clearTimeout(expiry);
    });
  });
}
