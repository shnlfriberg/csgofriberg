import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { persistRoomId, readRoomId, useRoomSession } from '../../src/hooks/useRoomSession';

const { socket, handlers } = vi.hoisted(() => {
  const handlers = new Map<string, Set<(...args: any[]) => void>>();
  return {
    handlers,
    socket: {
      connected: true,
      on: vi.fn((event: string, fn: (...args: any[]) => void) => {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event)!.add(fn);
      }),
      off: vi.fn((event: string, fn: (...args: any[]) => void) => {
        handlers.get(event)?.delete(fn);
      }),
    },
  };
});

vi.mock('../../src/api/socket', () => ({ getSocket: () => socket }));

function emitSocket(event: string, ...args: any[]) {
  handlers.get(event)?.forEach((fn) => fn(...args));
}

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
}

describe('useRoomSession', () => {
  it('waits for a room socket connection before the initial state read when configured', () => {
    const fetchState = vi.fn(async () => undefined);
    socket.connected = false;
    persistRoomId('test-room', 'room-1');
    const { unmount } = renderHook(() => useRoomSession({
      storageKey: 'test-room', changeEvents: 'test:changed', fetchOnMount: 'when-connected', fetchState,
    }));
    expect(fetchState).not.toHaveBeenCalled();
    socket.connected = true;
    act(() => emitSocket('connect'));
    expect(fetchState).toHaveBeenCalledTimes(1);
    unmount();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    sessionStorage.clear();
    handlers.clear();
    socket.connected = true;
    socket.on.mockClear();
    socket.off.mockClear();
    setDocumentHidden(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    setDocumentHidden(false);
  });

  it('persists and clears identity-scoped room IDs in sessionStorage', () => {
    expect(readRoomId('chain:room:42')).toBeNull();
    persistRoomId('chain:room:42', 'room-abc');
    expect(readRoomId('chain:room:42')).toBe('room-abc');
    persistRoomId('chain:room:42', null);
    expect(readRoomId('chain:room:42')).toBeNull();
  });

  it('coalesces overlapping refresh() calls into a single follow-up request', async () => {
    persistRoomId('timeline:room:guest', 'room-1');
    const resolvers: Array<() => void> = [];
    const fetchState = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const { result } = renderHook(() =>
      useRoomSession({
        storageKey: 'timeline:room:guest',
        fetchState,
        fallbackPollMs: 0,
      }),
    );

    // Initial mount triggered the first in-flight fetch.
    expect(fetchState).toHaveBeenCalledTimes(1);
    expect(fetchState).toHaveBeenCalledWith('room-1');

    // Multiple concurrent refresh() calls while first is in flight collapse into one queued follow-up.
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    let p3!: Promise<void>;
    act(() => {
      p1 = result.current.refresh();
      p2 = result.current.refresh();
      p3 = result.current.refresh();
    });
    expect(fetchState).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvers.shift()!();
      await Promise.resolve();
    });
    expect(fetchState).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvers.shift()!();
      await Promise.all([p1, p2, p3]);
    });
    expect(fetchState).toHaveBeenCalledTimes(2);
  });

  it('merges and throttles focus + visibilitychange resyncs and respects resyncThrottleMs', async () => {
    persistRoomId('chain:room:guest', 'room-2');
    const fetchState = vi.fn(async () => {});

    renderHook(() =>
      useRoomSession({
        storageKey: 'chain:room:guest',
        fetchState,
        resyncThrottleMs: 1_500,
        fallbackPollMs: 0,
      }),
    );

    expect(fetchState).toHaveBeenCalledTimes(1);

    // Within throttle window: focus and visibilitychange are ignored.
    act(() => {
      vi.advanceTimersByTime(500);
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(fetchState).toHaveBeenCalledTimes(1);

    // After throttle window: simultaneous visibilitychange + focus triggers only ONE resync.
    await act(async () => {
      vi.advanceTimersByTime(1_200);
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(fetchState).toHaveBeenCalledTimes(2);
  });

  it('pauses fallback polling while document.hidden and resumes on visibilitychange', async () => {
    persistRoomId('timeline:room:guest', 'room-3');
    const fetchState = vi.fn(async () => {});

    renderHook(() =>
      useRoomSession({
        storageKey: 'timeline:room:guest',
        fetchState,
        resyncThrottleMs: 1_500,
        fallbackPollMs: 60_000,
      }),
    );

    expect(fetchState).toHaveBeenCalledTimes(1);

    // Tab goes hidden: polling must pause completely.
    act(() => {
      setDocumentHidden(true);
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(180_000);
      window.dispatchEvent(new Event('focus'));
    });
    expect(fetchState).toHaveBeenCalledTimes(1);

    // Tab becomes visible again: triggers one throttled resync and resumes 60s poll.
    await act(async () => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(fetchState).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    expect(fetchState).toHaveBeenCalledTimes(3);
  });

  it('filters socket changeEvents by roomId and calls onUnwatch on room clear and unmount', async () => {
    persistRoomId('timeline:room:guest', 'room-A');
    const fetchState = vi.fn(async () => {});
    const onUnwatch = vi.fn();

    const { result, unmount } = renderHook(() =>
      useRoomSession({
        storageKey: 'timeline:room:guest',
        fetchState,
        changeEvents: 'timeline:changed',
        onUnwatch,
        fallbackPollMs: 0,
      }),
    );

    expect(fetchState).toHaveBeenCalledTimes(1);

    // Unrelated room ID is ignored.
    act(() => {
      emitSocket('timeline:changed', { id: 'room-OTHER' });
    });
    expect(fetchState).toHaveBeenCalledTimes(1);

    // Matching room ID triggers refresh.
    await act(async () => {
      emitSocket('timeline:changed', { id: 'room-A' });
      await Promise.resolve();
    });
    expect(fetchState).toHaveBeenCalledTimes(2);

    // Switching rooms unwatches the previous room.
    act(() => {
      result.current.setRoomId('room-B');
    });
    expect(onUnwatch).toHaveBeenCalledWith('room-A');
    expect(readRoomId('timeline:room:guest')).toBe('room-B');

    // Unmounting unwatches the current room.
    unmount();
    expect(onUnwatch).toHaveBeenCalledWith('room-B');
  });
});
