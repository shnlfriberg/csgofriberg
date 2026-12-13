import { useEffect, useRef } from 'react';
import { KERNEL_EVENTS, type GameId, type KernelFound } from '@friberg/shared-core';
import { getSocket } from '../api/socket';

export interface UseMatchmakingQueueOptions {
  /** Filter `room-kernel:found` events to this game ID. */
  gameId: GameId;
  /** Whether the client is currently waiting in the queue. */
  queued: boolean;
  /** Called when matchmaking pairs the player into a room for `gameId`. */
  onFound: (roomId: string) => void;
  /** Optional periodic heartbeat/renew callback while `queued` is true (single-flight). */
  onHeartbeat?: () => Promise<void> | void;
  /** Interval in milliseconds between heartbeats. Default: 4000. */
  heartbeatIntervalMs?: number;
  /** Optional error callback when `onHeartbeat` rejects. */
  onHeartbeatError?: (error: unknown) => void;
  /** Optional cancel callback executed on unmount if still queued. */
  onUnmountCancel?: () => Promise<unknown> | void;
  /** Pause heartbeat while `document.hidden` is true. Default: false. */
  pauseWhenHidden?: boolean;
  /** Enable listening for `room-kernel:found`. Default: true. */
  enabled?: boolean;
}

/**
 * Shared matchmaking queue helper:
 * - Listens to `KERNEL_EVENTS.found` (`room-kernel:found`) filtered by `gameId`
 * - Runs a non-overlapping periodic heartbeat/renew interval while `queued`
 * - Cleans up listeners, interval, and optional queue cancellation on stop/unmount
 */
export function useMatchmakingQueue({
  gameId,
  queued,
  onFound,
  onHeartbeat,
  heartbeatIntervalMs = 4_000,
  onHeartbeatError,
  onUnmountCancel,
  pauseWhenHidden = false,
  enabled = true,
}: UseMatchmakingQueueOptions): void {
  const onFoundRef = useRef(onFound);
  onFoundRef.current = onFound;
  const onHeartbeatRef = useRef(onHeartbeat);
  onHeartbeatRef.current = onHeartbeat;
  const onHeartbeatErrorRef = useRef(onHeartbeatError);
  onHeartbeatErrorRef.current = onHeartbeatError;
  const onUnmountCancelRef = useRef(onUnmountCancel);
  onUnmountCancelRef.current = onUnmountCancel;
  const queuedRef = useRef(queued);
  queuedRef.current = queued;

  useEffect(() => {
    if (!enabled) return;
    const socket = getSocket();
    const handleFound = (payload: KernelFound) => {
      if (payload?.game === gameId && typeof payload.roomId === 'string') {
        onFoundRef.current(payload.roomId);
      }
    };
    socket.on(KERNEL_EVENTS.found, handleFound);
    return () => {
      socket.off(KERNEL_EVENTS.found, handleFound);
    };
  }, [enabled, gameId]);

  useEffect(() => {
    if (!enabled || !queued || !onHeartbeatRef.current || heartbeatIntervalMs <= 0) return;
    let active = true;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (!active || inFlight) return;
      if (pauseWhenHidden && typeof document !== 'undefined' && document.hidden) return;
      const heartbeat = onHeartbeatRef.current;
      if (!heartbeat) return;
      inFlight = true;
      Promise.resolve()
        .then(() => heartbeat())
        .catch((error) => {
          if (active) onHeartbeatErrorRef.current?.(error);
        })
        .finally(() => {
          inFlight = false;
        });
    }, heartbeatIntervalMs);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [enabled, queued, heartbeatIntervalMs, pauseWhenHidden]);

  useEffect(() => {
    return () => {
      if (queuedRef.current) {
        void onUnmountCancelRef.current?.();
      }
    };
  }, []);
}
