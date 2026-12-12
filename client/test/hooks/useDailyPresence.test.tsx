import { cleanup, fireEvent, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDailyPresence } from '../../src/hooks/useDailyPresence';

const socket = vi.hoisted(() => ({ connected: true, on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../src/api/socket', () => ({ getSocket: () => socket }));
const signal = { mode: 'gridDaily', gameId: 'board' } as const;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  socket.connected = true;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('removes hidden and idle games, then resumes after interaction without a new game', () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const { unmount } = renderHook(() => useDailyPresence(signal.mode, signal.gameId));
  expect(socket.emit).toHaveBeenLastCalledWith('presence:daily', signal);
  vi.advanceTimersByTime(60_000);
  expect(socket.emit).toHaveBeenCalledTimes(2);
  hidden.mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  expect(socket.emit).toHaveBeenLastCalledWith('presence:daily', null);
  vi.advanceTimersByTime(360_000);
  expect(socket.emit).toHaveBeenCalledTimes(3);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  expect(socket.emit).toHaveBeenLastCalledWith('presence:daily', signal);
  vi.advanceTimersByTime(300_000);
  expect(socket.emit).toHaveBeenLastCalledWith('presence:daily', null);
  fireEvent.keyDown(document, { key: 'ArrowDown' });
  expect(socket.emit).toHaveBeenLastCalledWith('presence:daily', signal);
  fireEvent(window, new Event('pagehide'));
  expect(socket.emit).toHaveBeenLastCalledWith('presence:daily', null);
  fireEvent(window, new Event('pageshow'));
  expect(socket.emit).toHaveBeenLastCalledWith('presence:daily', signal);
  unmount();
  expect(socket.emit).toHaveBeenLastCalledWith('presence:daily', null);
  expect(socket.off).toHaveBeenCalledWith('connect', socket.on.mock.calls[0][1]);
  const calls = socket.emit.mock.calls.length;
  vi.advanceTimersByTime(360_000);
  fireEvent.pointerDown(document);
  expect(socket.emit).toHaveBeenCalledTimes(calls);
});

it('does not queue disconnected heartbeats, reports on reconnect and stops on completion', () => {
  socket.connected = false;
  const { rerender } = renderHook(({ id }: { id: string | null }) => useDailyPresence('classicDaily', id),
    { initialProps: { id: 'daily' } as { id: string | null } });
  vi.advanceTimersByTime(60_000);
  expect(socket.emit).not.toHaveBeenCalled();
  socket.connected = true;
  socket.on.mock.calls[0][1]();
  expect(socket.emit).toHaveBeenCalledWith('presence:daily', { mode: 'classicDaily', gameId: 'daily' });
  rerender({ id: null });
  vi.advanceTimersByTime(360_000);
  expect(socket.emit).toHaveBeenLastCalledWith('presence:daily', null);
  expect(socket.emit).toHaveBeenCalledTimes(2);
});
