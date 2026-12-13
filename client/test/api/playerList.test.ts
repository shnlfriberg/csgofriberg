import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/api/client';
import {
  clearPlayerListCache,
  getCachedGamePlayerList,
  getGamePlayerList,
  getPlayerList,
  searchPlayerList,
  subscribeGamePlayerList,
  subscribePlayerList,
} from '../../src/api/playerList';

vi.mock('../../src/api/client', () => ({
  api: { get: vi.fn() },
}));

const get = vi.mocked(api.get);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('playerList cache', () => {
  beforeEach(() => {
    clearPlayerListCache();
    localStorage.clear();
    get.mockReset();
  });

  it('returns stored players immediately and revalidates once in the background', async () => {
    const cached = [{ id: 1, nickname: 'cached' }];
    const updated = [{ id: 2, nickname: 'updated' }];
    localStorage.setItem('player-list-v1', JSON.stringify({ version: '1', players: cached }));
    const request = deferred<any>();
    get.mockReturnValue(request.promise);
    const listener = vi.fn();
    const unsubscribe = subscribePlayerList(listener);

    await expect(getPlayerList()).resolves.toEqual(cached);
    await expect(getPlayerList()).resolves.toEqual(cached);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/players/list', expect.objectContaining({
      headers: { 'If-None-Match': '"players-1"' },
    }));
    expect(listener).not.toHaveBeenCalled();

    request.resolve({ status: 200, data: { version: '2', players: updated } });
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(updated));
    await expect(getPlayerList()).resolves.toEqual(updated);

    unsubscribe();
  });

  it('matches leet nicknames while keeping direct matches ahead of equivalents', () => {
    const players = [
      { id: 1, nickname: 's1mple' },
      { id: 2, nickname: 'simplex' },
      { id: 3, nickname: 'B1t' },
      { id: 4, nickname: 'bitwise' },
      { id: 5, nickname: 'f0rest' },
      { id: 6, nickname: 'fl1t' },
      { id: 7, nickname: 'lucky' },
    ];

    expect(searchPlayerList(players, 'simple').map((player) => player.nickname))
      .toEqual(['s1mple', 'simplex']);
    expect(searchPlayerList(players, 'bit').map((player) => player.nickname))
      .toEqual(['B1t', 'bitwise']);
    expect(searchPlayerList(players, 'forest').map((player) => player.nickname))
      .toEqual(['f0rest']);
    expect(searchPlayerList(players, 'slmple').map((player) => player.nickname))
      .toEqual(['s1mple']);
    expect(searchPlayerList(players, 'fllt').map((player) => player.nickname))
      .toEqual(['fl1t']);
    expect(searchPlayerList(players, '1ucky').map((player) => player.nickname))
      .toEqual(['lucky']);
    expect(searchPlayerList([{ id: 8, nickname: 'lily' }], 'iily'))
      .toEqual([]);
  });

  it('caches gridRoster in memory and localStorage, deduplicates in-flight, and revalidates with 304', async () => {
    const initial = [{ id: 1, nickname: 's1mple', hasPhoto: true }];
    const req1 = deferred<any>();
    get.mockReturnValueOnce(req1.promise);

    // Single-flight deduplication on cold fetch (no extra headers for backwards compatibility)
    const p1 = getGamePlayerList('gridRoster', 'roster-a');
    const p2 = getGamePlayerList('gridRoster', 'roster-a');
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/players/list', { params: { gridRoster: 'roster-a' } });

    req1.resolve({ status: 200, data: { version: 'v1', players: initial } });
    await expect(p1).resolves.toEqual(initial);
    await expect(p2).resolves.toEqual(initial);
    expect(getCachedGamePlayerList('gridRoster', 'roster-a')).toEqual(initial);

    // Immediate cache hit within 30s revalidation window makes 0 extra network requests
    await expect(getGamePlayerList('gridRoster', 'roster-a')).resolves.toEqual(initial);
    expect(get).toHaveBeenCalledTimes(1);

    // Persisted to localStorage (max 2 rosters)
    const stored = JSON.parse(localStorage.getItem('player-list-grid-v1') ?? '[]');
    expect(stored).toEqual([{ key: 'roster-a', version: 'v1', players: initial }]);
  });

  it('hydrates gridRoster from localStorage, supports 304 and updated background revalidation, and clears cleanly', async () => {
    const cached = [{ id: 10, nickname: 'NiKo', hasPhoto: true }];
    const updated = [{ id: 10, nickname: 'NiKo', hasPhoto: true }, { id: 11, nickname: 'm0NESY' }];
    localStorage.setItem(
      'player-list-grid-v1',
      JSON.stringify([{ key: 'frozen-1', version: 'g1', players: cached }]),
    );

    // Synchronous cache hydration
    expect(getCachedGamePlayerList('gridRoster', 'frozen-1')).toEqual(cached);

    // 304 background revalidation keeps cached list without notifying listeners
    const req304 = deferred<any>();
    get.mockReturnValueOnce(req304.promise);
    const listener = vi.fn();
    const unsub = subscribeGamePlayerList('gridRoster', 'frozen-1', listener);

    await expect(getGamePlayerList('gridRoster', 'frozen-1')).resolves.toEqual(cached);
    expect(get).toHaveBeenCalledWith('/players/list', expect.objectContaining({
      params: { gridRoster: 'frozen-1' },
      headers: { 'If-None-Match': '"players-g1"' },
    }));
    req304.resolve({ status: 304, data: null });
    await Promise.resolve();
    expect(listener).not.toHaveBeenCalled();

    // Clear removes both memory and localStorage
    clearPlayerListCache();
    expect(getCachedGamePlayerList('gridRoster', 'frozen-1')).toBeNull();
    expect(localStorage.getItem('player-list-grid-v1')).toBeNull();

    // Re-hydrate and receive 200 with newer version -> notifies subscriber
    localStorage.setItem(
      'player-list-grid-v1',
      JSON.stringify([{ key: 'frozen-1', version: 'g1', players: cached }]),
    );
    const req200 = deferred<any>();
    get.mockReturnValueOnce(req200.promise);
    await expect(getGamePlayerList('gridRoster', 'frozen-1')).resolves.toEqual(cached);
    req200.resolve({ status: 200, data: { version: 'g2', players: updated } });
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(updated));
    expect(getCachedGamePlayerList('gridRoster', 'frozen-1')).toEqual(updated);

    unsub();
  });

  it('deduplicates chainGame in-flight without persisting to localStorage', async () => {
    const req = deferred<any>();
    get.mockReturnValueOnce(req.promise);
    const players = [{ id: 5, nickname: 'device' }];

    const p1 = getGamePlayerList('chainGame', 'game-1');
    const p2 = getGamePlayerList('chainGame', 'game-1');
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/players/list', { params: { chainGame: 'game-1' } });

    req.resolve({ status: 200, data: { players } });
    await expect(p1).resolves.toEqual(players);
    await expect(p2).resolves.toEqual(players);
    expect(getCachedGamePlayerList('chainGame', 'game-1')).toBeNull();
    expect(localStorage.getItem('player-list-grid-v1')).toBeNull();
  });
});
