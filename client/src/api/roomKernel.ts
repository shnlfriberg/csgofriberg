import type { Socket } from 'socket.io-client';
import {
  GAME_IDS,
  KERNEL_EVENTS,
  isGameId,
  type GameId,
  type OccupancyConflict,
  type OccupancyRef,
  type OccupancySummary,
} from '@friberg/shared-core';
import { getSocket } from './socket';
import { requestId } from '../utils/requestId';

/**
 * Client side of the server room kernel shared by classic rooms, 图寻 rooms,
 * 卡牌连接 matches, 时间线好友房 and CS 接龙 rooms.
 */
export { GAME_IDS, KERNEL_EVENTS, isGameId };
export type { GameId, OccupancyConflict, OccupancyRef, OccupancySummary };

/** Envelope ACK used by entertainment multiplayer Socket commands. */
export function roomAction<T>(event: string, payload: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => getSocket().timeout(10000).emit(event, payload,
    (error: unknown, result: { ok: boolean; code?: string; data: T; occupied?: unknown }) => {
      if (error) reject(error);
      else if (!result?.ok) reject({ code: result?.code || 'INTERNAL_ERROR', ...(result?.occupied ? { occupied: result.occupied } : {}) });
      else resolve(result.data);
    }));
}

/** Protocol versions this client speaks, announced once per socket connection. */
const SUPPORTED: Partial<Record<GameId, number>> = { location: 2 };
const HELLO_TIMEOUT_MS = 3000;
let negotiated: { socket: Socket; id: string | undefined; promise: Promise<Partial<Record<GameId, number>>> } | null = null;

/**
 * Negotiate protocol versions for the current connection. Old servers do not
 * answer; the promise then resolves to `{}` and pages keep using protocol v1.
 */
export function negotiateRoomProtocols(socket: Socket = getSocket()): Promise<Partial<Record<GameId, number>>> {
  if (negotiated && negotiated.socket === socket && negotiated.id === socket.id && socket.connected) return negotiated.promise;
  const promise = new Promise<Partial<Record<GameId, number>>>((resolve) => {
    if (!socket.connected || typeof socket.timeout !== 'function') {
      resolve({});
      return;
    }
    socket.timeout(HELLO_TIMEOUT_MS).emit(KERNEL_EVENTS.hello, { protocols: SUPPORTED }, (error: unknown, result: { ok?: boolean; protocols?: Partial<Record<GameId, number>> }) => {
      resolve(!error && result?.ok ? result.protocols ?? {} : {});
    });
  });
  negotiated = { socket, id: socket.id, promise };
  return promise;
}

export async function roomProtocol(game: GameId): Promise<number> {
  return (await negotiateRoomProtocols())[game] ?? 1;
}

/** Extract the "seated elsewhere" details from an ack or HTTP error, if any. */
export function occupiedOf(value: unknown): OccupancyRef | null {
  const source = value as { occupied?: unknown; response?: { data?: { occupied?: unknown } } } | null;
  const occupied = (source?.occupied ?? source?.response?.data?.occupied) as Partial<OccupancyRef> | undefined;
  if (!occupied || typeof occupied.roomId !== 'string' || !isGameId(occupied.game)) return null;
  return occupied as OccupancyRef;
}

const locationRoomKey = (userId: number | null | undefined) => `location:room:${userId || 'guest'}`;

/** Where the player continues an occupied room. */
export function occupiedPath(ref: OccupancyRef, userId?: number | null): string {
  if (ref.game === 'timeline-sort') {
    try { sessionStorage.setItem('timeline:room:'+(userId??'guest'),ref.roomId); } catch { /* optional */ }
    return '/entertainment/timeline-sort?scene=friend';
  }
  if (ref.game === 'cs-chain') {
    sessionStorage.setItem('chain:room:'+(userId??'guest'),ref.roomId);
    return '/entertainment/cs-chain/multi';
  }
  if (ref.game === 'classic') return '/multi/room';
  if (ref.game === 'location') {
    try {
      sessionStorage.setItem(locationRoomKey(userId), ref.roomId);
    } catch {
      /* the page also restores from its own storage */
    }
    return '/entertainment/location/multi';
  }
  return '/entertainment/card-link';
}

/** Leave the occupied room through that game's own leave action. */
export async function leaveOccupied(ref: OccupancyRef): Promise<void> {
  if (ref.game === 'timeline-sort') {
    const state=await roomAction<{round:string}>('timeline:state',{id:ref.roomId});
    await roomAction('timeline:action',{id:ref.roomId,round:state.round,action:'leave'});
    return;
  }
  if (ref.game === 'cs-chain') {
    const state=await roomAction<{round:string}>('chain:state',{id:ref.roomId});
    await roomAction('chain:action',{id:ref.roomId,round:state.round,action:'leave'});
    return;
  }
  if (ref.game === 'card-link') {
    await roomAction('card-link:control', { id: ref.roomId, action: 'leave', requestId: requestId() });
    return;
  }
  const socket = getSocket();
  const [event, payload] = ref.game === 'classic'
    ? ['room:leave', {}]
    : ['location:room:leave', { roomId: ref.roomId }];
  await new Promise<void>((resolve, reject) => {
    socket.timeout(10000).emit(event, payload, (error: unknown, result: { ok?: boolean; code?: string } | undefined) => {
      if (error) reject(error);
      else if (result && (result.ok === false || (result.code && result.code !== 'NOT_IN_ROOM'))) reject(result);
      else resolve();
    });
  });
}
