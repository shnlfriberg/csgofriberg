import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { getSocket } from '../api/socket';
import { readSession, writeSession } from '../utils/sessionStorage';

export const DEFAULT_RESYNC_THROTTLE_MS = 1_500;
export const DEFAULT_FALLBACK_POLL_MS = 60_000;

/** Read an identity-scoped multiplayer room ID from sessionStorage. */
export function readRoomId(storageKey: string): string | null {
  return readSession(storageKey);
}

/** Persist or clear an identity-scoped multiplayer room ID in sessionStorage. */
export function persistRoomId(storageKey: string, roomId: string | null): void {
  writeSession(storageKey, roomId);
}

export interface SetRoomIdOptions {
  /** Whether to write the change to sessionStorage (default: true). */
  persist?: boolean;
}

export interface UseRoomSessionOptions {
  /** Identity-scoped sessionStorage key (e.g. `timeline:room:42`, `chain:room:guest`). */
  storageKey: string;
  /** Fetch the latest room snapshot for `roomId`. Invoked through single-flight coalesced `refresh()`. */
  fetchState: (roomId: string) => Promise<void>;
  /**
   * Optional callback invoked on socket `connect` (and initially when already connected)
   * if there is no active roomId yet (e.g. server-side active room resume).
   * Returning a roomId adopts it (without overwriting a concurrently set ID) and refreshes.
   */
  onConnectWithoutRoom?: () => Promise<string | null | undefined> | string | null | undefined | void;
  /**
   * Socket event name(s) indicating remote room updates.
   * Payloads containing `{ id: string }` only refresh when `payload.id === currentRoomId`.
   */
  changeEvents?: string | readonly string[];
  /** Cleanup callback called on unmount or when leaving a watched roomId. */
  onUnwatch?: (roomId: string) => Promise<unknown> | void;
  /** Optional notification when socket connection state changes. */
  onConnectChange?: (connected: boolean) => void;
  /**
   * When an initial roomId exists on mount / storageKey change:
   * - `'always'`: immediately call `refresh()` even before `connect` fires
   * - `'when-connected'`: only trigger initial sync if `socket.connected` is true (otherwise wait for `connect`)
   * Default: `'always'`.
   */
  fetchOnMount?: 'always' | 'when-connected';
  /** Minimum interval (ms) between visibility/focus resyncs. Default: 1500. */
  resyncThrottleMs?: number;
  /** Long-period visibility-aware fallback poll interval (ms); 0 disables. Default: 60000. */
  fallbackPollMs?: number;
  /** Enable or disable listeners and polling. Default: true. */
  enabled?: boolean;
}

export interface UseRoomSessionResult {
  roomId: string | null;
  roomIdRef: MutableRefObject<string | null>;
  setRoomId: (id: string | null, options?: SetRoomIdOptions) => void;
  /** Single-flight coalesced state refresh (queues at most one follow-up while in flight). */
  refresh: () => Promise<void>;
  /** Record that fresh room state was just applied, resetting the focus/visibility throttle window. */
  markSynced: () => void;
  connected: boolean;
}

/**
 * Shared multiplayer room session lifecycle:
 * - Identity-scoped sessionStorage persistence (`readRoomId` / `persistRoomId`)
 * - Single-flight coalesced `refresh()`
 * - Merged & throttled `window.focus` + `document.visibilitychange` resync (paused when hidden)
 * - Long-period (60s) visibility-aware fallback poll (paused when hidden)
 * - Automatic `onUnwatch` cleanup on room switch or unmount
 */
export function useRoomSession({
  storageKey,
  fetchState,
  onConnectWithoutRoom,
  changeEvents,
  onUnwatch,
  onConnectChange,
  fetchOnMount = 'always',
  resyncThrottleMs = DEFAULT_RESYNC_THROTTLE_MS,
  fallbackPollMs = DEFAULT_FALLBACK_POLL_MS,
  enabled = true,
}: UseRoomSessionOptions): UseRoomSessionResult {
  const [roomId, setRoomIdState] = useState<string | null>(() => readRoomId(storageKey));
  const [connected, setConnected] = useState<boolean>(() => Boolean(getSocket().connected));

  const roomIdRef = useRef<string | null>(roomId);
  const storageKeyRef = useRef(storageKey);
  const mountedRef = useRef(true);
  const lastSyncRef = useRef(0);
  const inFlightRef = useRef<{ id: string; again: boolean; promise: Promise<void> } | null>(null);

  const fetchStateRef = useRef(fetchState);
  fetchStateRef.current = fetchState;
  const onConnectWithoutRoomRef = useRef(onConnectWithoutRoom);
  onConnectWithoutRoomRef.current = onConnectWithoutRoom;
  const onUnwatchRef = useRef(onUnwatch);
  onUnwatchRef.current = onUnwatch;
  const onConnectChangeRef = useRef(onConnectChange);
  onConnectChangeRef.current = onConnectChange;

  const eventKey = Array.isArray(changeEvents)
    ? changeEvents.join('\0')
    : typeof changeEvents === 'string'
      ? changeEvents
      : '';

  // Keep roomId in sync if storageKey changes (e.g. account switch without remount).
  useEffect(() => {
    if (storageKeyRef.current === storageKey) return;
    storageKeyRef.current = storageKey;
    const saved = readRoomId(storageKey);
    roomIdRef.current = saved;
    setRoomIdState(saved);
  }, [storageKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const markSynced = useCallback(() => {
    lastSyncRef.current = Date.now();
  }, []);

  const setRoomId = useCallback(
    (value: string | null, options?: SetRoomIdOptions) => {
      roomIdRef.current = value;
      if (options?.persist !== false) {
        persistRoomId(storageKeyRef.current, value);
      }
      setRoomIdState(value);
    },
    [],
  );

  const refresh = useCallback(async () => {
    const saved = roomIdRef.current;
    if (!saved || !mountedRef.current) return;
    if (inFlightRef.current?.id === saved) {
      inFlightRef.current.again = true;
      return inFlightRef.current.promise;
    }
    const job = { id: saved, again: false, promise: Promise.resolve() };
    inFlightRef.current = job;
    job.promise = (async () => {
      do {
        job.again = false;
        lastSyncRef.current = Date.now();
        await fetchStateRef.current(saved);
      } while (job.again && mountedRef.current && roomIdRef.current === saved);
    })().finally(() => {
      if (inFlightRef.current === job) inFlightRef.current = null;
    });
    return job.promise;
  }, []);

  // Unwatch previous room when roomId changes or component unmounts.
  useEffect(() => {
    if (!enabled || !roomId) return;
    return () => {
      void onUnwatchRef.current?.(roomId);
    };
  }, [enabled, roomId]);

  // Socket events, merged throttled focus/visibilitychange resync, and visibility-aware fallback poll.
  useEffect(() => {
    if (!enabled) return;
    const socket = getSocket();
    const events = eventKey ? eventKey.split('\0') : [];

    const handleConnect = async () => {
      if (!mountedRef.current) return;
      setConnected(true);
      onConnectChangeRef.current?.(true);
      if (roomIdRef.current) {
        void refresh();
        return;
      }
      const resumeFn = onConnectWithoutRoomRef.current;
      if (!resumeFn) return;
      try {
        const resumedId = await resumeFn();
        if (mountedRef.current && resumedId && !roomIdRef.current) {
          roomIdRef.current = resumedId;
          setRoomIdState(resumedId);
          void refresh();
        }
      } catch {
        /* Next connection retries. */
      }
    };

    const handleDisconnect = () => {
      if (!mountedRef.current) return;
      setConnected(false);
      onConnectChangeRef.current?.(false);
    };

    const handleChanged = (payload?: { id?: string }) => {
      const current = roomIdRef.current;
      if (!current) return;
      if (payload && typeof payload.id === 'string' && payload.id !== current) return;
      void refresh();
    };

    const resyncIfForeground = () => {
      if (document.hidden || !socket.connected || !roomIdRef.current) return;
      if (Date.now() - lastSyncRef.current < resyncThrottleMs) return;
      void refresh();
    };

    let pollTimer: number | undefined;
    const stopPoll = () => {
      if (pollTimer !== undefined) {
        window.clearInterval(pollTimer);
        pollTimer = undefined;
      }
    };
    const startPoll = () => {
      stopPoll();
      if (fallbackPollMs <= 0 || document.hidden) return;
      pollTimer = window.setInterval(() => {
        if (!document.hidden && socket.connected && roomIdRef.current) {
          void refresh();
        }
      }, fallbackPollMs);
    };

    const handleVisibility = () => {
      if (document.hidden) {
        stopPoll();
        return;
      }
      startPoll();
      resyncIfForeground();
    };

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    for (const event of events) {
      socket.on(event, handleChanged);
    }
    window.addEventListener('focus', resyncIfForeground);
    document.addEventListener('visibilitychange', handleVisibility);

    if (socket.connected) {
      void handleConnect();
    } else if (fetchOnMount === 'always' && roomIdRef.current) {
      void refresh();
    }

    startPoll();

    return () => {
      stopPoll();
      window.removeEventListener('focus', resyncIfForeground);
      document.removeEventListener('visibilitychange', handleVisibility);
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      for (const event of events) {
        socket.off(event, handleChanged);
      }
    };
  }, [enabled, eventKey, fallbackPollMs, fetchOnMount, refresh, resyncThrottleMs, storageKey]);

  return {
    roomId,
    roomIdRef,
    setRoomId,
    refresh,
    markSynced,
    connected,
  };
}
